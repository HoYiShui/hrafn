import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import study_agent as agent
import study_evidence as ev
from test_study_evidence import SESSION, TASK, fixture


class StudyAgentTest(unittest.TestCase):
    def test_requires_matching_final_single_block(self):
        event = str(uuid4())
        block = '```python\nprint(123)\n```'
        reply = dict(event_ref=event, state='reply', text=block)
        self.assertEqual(agent.get_script(reply, event), b'print(123)\n')
        for changed in [dict(state='pending'), dict(event_ref=str(uuid4())), dict(text=block + '\n' + block),
                        dict(text='```sh\ntrue\n```'), dict(text='```python\npass'), dict(text='plain text')]:
            with self.subTest(changed=changed), self.assertRaises(ev.Invalid):
                agent.get_script({**reply, **changed}, event)

    def test_pending_never_executes_and_source_is_rechecked(self):
        event = str(uuid4())
        for available in (True, False):
            data = fixture()
            script = 'print("{}")'
            responses = [dict(event_ref=event), dict(event_ref=event, state='pending', progress={'preview': 'ignore'}),
                         dict(event_ref=event, state='reply', text=f'```python\n{script}\n```')]
            with self.subTest(available=available), tempfile.TemporaryDirectory() as folder, \
                    patch.object(agent, 'request_session', side_effect=responses) as api, \
                    patch.object(ev, 'fetch_response', side_effect=[data, data if available else ev.Invalid('HTTP 404')]), \
                    patch.object(agent.time, 'sleep'), patch.object(agent.runtime, 'run_isolated', return_value={'result': {}}) as execute:
                args = (SESSION, TASK, 2, 'test', Path(folder), 10, False)
                if available:
                    run = agent.run_question(*args)
                    self.assertEqual((run / 'analysis.py').read_text(), script + '\n')
                    execute.assert_called_once()
                else:
                    with self.assertRaisesRegex(ev.Invalid, 'HTTP 404'):
                        agent.run_question(*args)
                    execute.assert_not_called()
                send, poll, done = api.call_args_list
                self.assertTrue(send.args[1]['discussion_only'])
                self.assertEqual(poll.args, (f'/v1/results/{send.args[2]}?scope=session:{SESSION}&progress=1',))
                self.assertEqual(done.args, poll.args)

    def test_no_submission_before_source_or_input_validation(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(agent, 'request_session') as api:
            for text in [' ', 'a\x00b', '🚀' * 2100]:
                with self.assertRaises(ev.Invalid):
                    agent.run_question(SESSION, TASK, 2, text, Path(folder), 10, False)
            with patch.object(ev, 'fetch_response', return_value=fixture()), self.assertRaises(ev.Invalid):
                agent.run_question(SESSION, TASK, 1, 'test', Path(folder), 10, False)
            api.assert_not_called()


if __name__ == '__main__':
    unittest.main()
