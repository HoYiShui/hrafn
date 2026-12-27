"""Serve a locally installed BGE-M3 ONNX export on a private Unix socket."""
import argparse
import json
import os
from pathlib import Path
import socketserver
import stat
import time

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


def build_ranker(directory):
    tokenizer = Tokenizer.from_file(str(directory / 'tokenizer.json'))
    tokenizer.enable_truncation(max_length=512)
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id('<pad>'))
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(6, os.cpu_count() or 1)
    model = ort.InferenceSession(str(directory / 'model.onnx'), options, providers=['CPUExecutionProvider'])

    def rank(texts):
        vectors = [None] * len(texts)
        # Leave time for Core to reopen sources within its four-second access deadline.
        # Null scores keep incomplete scans distinguishable from low similarity.
        deadline = time.monotonic() + 1.8
        order = sorted(range(1, len(texts)), key=lambda i: len(texts[i]))
        order.insert(0, 0)
        start = 0
        while start < len(order) and time.monotonic() < deadline:
            end = start + 1
            while end < min(start + 16, len(order)) and (end + 1 - start) * max(len(texts[order[start]]), len(texts[order[end]])) <= 320:
                end += 1
            indices = order[start:end]
            start = end
            batch = tokenizer.encode_batch([texts[i] for i in indices])
            inputs = {'input_ids': np.array([item.ids for item in batch], dtype=np.int64),
                      'attention_mask': np.array([item.attention_mask for item in batch], dtype=np.int64)}
            embeddings, = model.run(['sentence_embedding'], inputs)
            for index, vector in zip(indices, embeddings, strict=True):
                vectors[index] = vector / np.linalg.norm(vector)
        return [None if v is None else float(v @ vectors[0]) for v in vectors[1:]]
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
    with socketserver.UnixStreamServer(str(args.socket), Request) as server:
        try:
            server.serve_forever()
        finally:
            args.socket.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
