"""Serve a locally installed BGE-M3 ONNX export on a private Unix socket."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import socketserver
import stat
import time

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


RANK_BUDGET_SECONDS = 1.8
VECTOR_TTL_SECONDS = 60
VECTOR_LIMIT = 256


def build_ranker(directory):
    tokenizer = Tokenizer.from_file(str(directory / 'tokenizer.json'))
    tokenizer.enable_truncation(max_length=512)
    tokenizer.no_padding()
    pad_id = tokenizer.token_to_id('<pad>')
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    model = ort.InferenceSession(str(directory / 'model.onnx'), options, providers=['CPUExecutionProvider'])
    # A native operator may still be running when the request has to return.
    inference = ThreadPoolExecutor(max_workers=1)

    # The socket server serializes requests. Only this model's completed vectors
    # are reused, never identifiers, source text, rankings or authorization decisions.
    cache = {}

    def expire():
        now = time.monotonic()
        while cache and next(iter(cache.values()))[0] <= now:
            del cache[next(iter(cache))]

    def rank(texts):
        # Leave time for Core to reopen sources within its four-second access deadline.
        deadline = time.monotonic() + RANK_BUDGET_SECONDS
        expire()
        keys = [sha256(text.encode()).digest() for text in texts]
        available = {key: cache[key][1] for key in keys if key in cache}
        missing = {key: text for key, text in zip(keys, texts) if key not in available}
        unique = list(missing)
        encoded = tokenizer.encode_batch_fast(list(missing.values())) if missing else []
        lengths = [len(item.ids) for item in encoded]
        first = int(keys[0] in missing)
        order = [*range(first), *sorted(range(first, len(unique)), key=lengths.__getitem__)]
        start = 0
        while start < len(order) and time.monotonic() < deadline:
            end = start + 1
            shortest = longest = lengths[order[start]]
            while end < min(start + 16, len(order)):
                length = lengths[order[end]]
                width = max(longest, length)
                if width > 2 * min(shortest, length) or (end + 1 - start) * width > 320:
                    break
                shortest, longest = min(shortest, length), width
                end += 1
            indices = order[start:end]
            start = end
            batch = [encoded[i] for i in indices]
            for item in batch:
                item.pad(longest, pad_id=pad_id)
            inputs = {'input_ids': np.array([item.ids for item in batch], dtype=np.int64),
                      'attention_mask': np.array([item.attention_mask for item in batch], dtype=np.int64)}
            if time.monotonic() >= deadline:
                break
            run_options = ort.RunOptions()
            pending = inference.submit(model.run, ['sentence_embedding'], inputs, run_options)
            try:
                embeddings, = pending.result(timeout=max(0, deadline - time.monotonic()))
            except TimeoutError:
                if not pending.cancel():
                    run_options.terminate = True
                break
            for index, vector in zip(indices, embeddings, strict=True):
                norm = np.linalg.norm(vector)
                if not np.isfinite(norm) or norm == 0:
                    continue
                key = unique[index]
                available[key] = vector / norm
                cache[key] = (time.monotonic() + VECTOR_TTL_SECONDS, available[key])
                while len(cache) > VECTOR_LIMIT:
                    del cache[next(iter(cache))]
        # A missing query cannot be combined even with previously scored candidates.
        query = available.get(keys[0])
        return [float(available[key] @ query) if query is not None and key in available else None
                for key in keys[1:]]
    rank.expire = expire
    return rank


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('socket', type=Path)
    args = parser.parse_args()
    parent = args.socket.parent.stat()
    if parent.st_uid != os.getuid() or stat.S_IMODE(parent.st_mode) != 0o700:
        parser.error('socket requires an owner-only directory (0700)')
    rank = build_ranker(args.directory)

    class Request(socketserver.StreamRequestHandler):
        def handle(self):
            self.connection.settimeout(3)
            try:
                texts = json.loads(self.rfile.readline(1024 * 1024))
                if isinstance(texts, list) and 2 <= len(texts) <= 129 and all(isinstance(s, str) for s in texts):
                    self.wfile.write(json.dumps(rank(texts), allow_nan=False).encode())
            except (ValueError, OSError):
                return

    os.umask(0o077)
    class Server(socketserver.UnixStreamServer):
        def service_actions(self):
            rank.expire()

    with Server(str(args.socket), Request) as server:
        try:
            server.serve_forever()
        finally:
            args.socket.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
