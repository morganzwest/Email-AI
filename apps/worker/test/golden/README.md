# Golden set

`<mailbox>.jsonl`, one line per message:

```json
{"message_id":"…","expected_folder_path":"/Inbox/Clients/Acme","expected_categories":["Client"],"expected_requires_action":true,"expected_response_required":true}
```

200 messages minimum per pilot mailbox, labelled by the mailbox owner in the
Taxonomy screen. Frozen: the set changes only when a label is wrong, never to
make a run pass.

Run against the real `LlmClient` on every prompt or model change. Report
precision and recall per architecture spec section 15, and fail the build if
filing precision drops more than three points below the previous run.

These files are per-pilot-mailbox and are **not** committed: they contain real
subjects and senders.
