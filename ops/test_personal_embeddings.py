from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
import unittest
from unittest.mock import Mock, patch

import numpy as np
from tokenizers import Tokenizer
from tokenizers.models import WordLevel
from tokenizers.pre_tokenizers import WhitespaceSplit

from ops import personal_embeddings


class PersonalEmbeddingsTest(unittest.TestCase):
    long_text = 'detail ' * 160
    short_text = 'counterexample' * 100
    texts = ['query query', long_text, short_text, 'note note']
    vectors = {1: (1.0, 0.0), 2: (0.0, 1.0), 3: (0.8, 0.6), 4: (0.6, 0.8)}

    def build_ranker_for_tests(self, run):
        vocab = {'<pad>': 0, 'query': 1, 'detail': 2, self.short_text: 3, 'note': 4}
        tokenizer = Tokenizer(WordLevel(vocab, unk_token='<pad>'))
        tokenizer.pre_tokenizer = WhitespaceSplit()
        inference = ThreadPoolExecutor(max_workers=1)
        self.addCleanup(inference.shutdown)
        with (
            patch.object(personal_embeddings, 'Tokenizer') as tokenizer_class,
            patch.object(personal_embeddings.ort, 'InferenceSession', return_value=Mock(run=run)),
            patch.object(personal_embeddings, 'ThreadPoolExecutor', return_value=inference),
        ):
            tokenizer_class.from_file.return_value = tokenizer
            return personal_embeddings.build_ranker(Path('.'))

    def test_batch_by_token_length_and_return_input_order(self):
        batches = []

        def run_for_tests(_outputs, inputs, _options):
            tokens = inputs['input_ids']
            batches.append((tokens[:, 0].tolist(), tokens.shape[1]))
            np.testing.assert_array_equal(inputs['attention_mask'], tokens != 0)
            return [np.array([self.vectors[token] for token in tokens[:, 0]])]

        rank = self.build_ranker_for_tests(run_for_tests)
        np.testing.assert_allclose(rank(self.texts), [0.0, 0.8, 0.6])
        self.assertEqual(batches, [([1, 3, 4], 2), ([2], 160)])

    def test_reuse_preserves_current_order_and_does_not_restore_omitted_candidates(self):
        seen = []

        def run(_outputs, inputs, _options):
            tokens = inputs['input_ids'][:, 0]
            seen.extend(tokens)
            return [np.array([self.vectors[token] for token in tokens])]

        rank = self.build_ranker_for_tests(run)
        with patch.object(personal_embeddings.time, 'monotonic', return_value=5):
            np.testing.assert_allclose(rank(self.texts + [self.long_text] * 125), [0.0, 0.8, 0.6] + [0.0] * 125)
        self.assertEqual(seen, [1, 3, 4, 2])
        with patch.object(personal_embeddings.time, 'monotonic', return_value=64):
            np.testing.assert_allclose(rank(['note note', 'query query', self.short_text]), [0.6, 0.96])
            self.assertEqual(seen, [1, 3, 4, 2])
        with patch.object(personal_embeddings.time, 'monotonic', return_value=65):
            rank.expire()
            self.assertEqual(rank(['query query', self.short_text]), [0.8])
            self.assertEqual(seen[4:], [1, 3])

    def test_eviction_and_new_query_without_time_do_not_fabricate_scores(self):
        seen = []

        def run(_outputs, inputs, _options):
            tokens = inputs['input_ids'][:, 0]
            seen.extend(tokens)
            return [np.array([self.vectors[token] for token in tokens])]

        rank = self.build_ranker_for_tests(run)
        with patch.object(personal_embeddings, 'VECTOR_LIMIT', 2):
            np.testing.assert_allclose(rank(self.texts), [0.0, 0.8, 0.6])
            with patch.object(personal_embeddings, 'RANK_BUDGET_SECONDS', 0):
                self.assertEqual(rank(['query query', 'note note', self.long_text]), [None, None])
            self.assertEqual(rank(['query query', self.long_text]), [0.0])
            self.assertEqual(seen, [1, 3, 4, 2, 1])

    def test_invalid_vectors_are_not_reused(self):
        calls = []

        def run(_outputs, inputs, _options):
            tokens = inputs['input_ids'][:, 0]
            calls.append(list(tokens))
            return [np.array([(0.0, 0.0) if len(calls) == 1 and token == 3 else self.vectors[token]
                              for token in tokens])]

        rank = self.build_ranker_for_tests(run)
        self.assertEqual(rank(['query query', self.short_text]), [None])
        self.assertEqual(rank(['query query', self.short_text]), [0.8])
        self.assertEqual(calls, [[1, 3], [3]])

    def test_inflight_long_batch_returns_null_and_keeps_short_scores(self):
        release = Event()
        finished = Event()
        long_runs = []

        def run_for_tests(_outputs, inputs, options):
            tokens = inputs['input_ids'][:, 0]
            if tokens[0] == 2:
                long_runs.append(options)
                release.wait(2)
                finished.set()
            return [np.array([self.vectors[token] for token in tokens])]

        rank = self.build_ranker_for_tests(run_for_tests)
        try:
            with patch.object(personal_embeddings, 'RANK_BUDGET_SECONDS', 0.25):
                scores = rank(self.texts)
            self.assertEqual(scores, [None, 0.8, 0.6])
            self.assertEqual(len(long_runs), 1)
            self.assertTrue(long_runs[0].terminate)
            self.assertFalse(finished.is_set())
        finally:
            release.set()
        self.assertEqual(rank(self.texts), [0.0, 0.8, 0.6])


if __name__ == '__main__':
    unittest.main()
