# Islo ACP real end-to-end report

- Generated: 2026-12-12T16:03:02+08:00
- CLI SHA-256: `ad50b5fb86b0dd2a4b6a3b4d686c6abd8c8c88c02aa168410478e63ea2b22129`
- Scope: one new Islo conversation (run `4d12bc15`), ACP session `40fe2b3e`, test host `host_541` on throw-away loopback ports and a temporary config directory.
- Left out on purpose: owner token, pairing code, local token, full ids, host paths, account data.

| Result | Check | Detail |
| --- | --- | --- |
| **pass** | agents.list: Islo is Tier 1 and launchable; the adapter is this hostd (`hostd islo-acp`) pointed at the probed CLI | `{"adapter":"hostd.exe islo-acp --dir \u003cconfig\u003e/islo --islo \u003cislo.exe\u003e","label":"Islo","launchable":true,"note":"Islo 在远端沙箱中执行,不能读写本机工作目录;factory / harness / model 由主机的 islo\\config.json 决定","tier":1}` |
| **pass** | sessions.spawn: ACP session id returned and mapped on disk; no remote conversation yet | `{"agentName":"Islo","bridgePid":14588,"mappingOnDisk":true,"protocolVersion":1,"runId":"","session":"40fe2b3e"}` |
| **pass** | turn 1: journal is user_prompt → reply chunk → exactly one turn_completed; reply is 收到 | `{"events":["user_prompt","agent_message_chunk","turn_completed"],"reply":"收到","seconds":15.161}` |
| **pass** | turn 1: one remote run was created; cloud shows one user message and one succeeded reply; journal text equals the cloud display_text | `{"cloud":{"composer":"idle","managerMessages":[{"status":"succeeded","text":"收到","userError":""}],"managerRunning":false,"userMessages":[{"chars":60,"starts":"请记住这个字符串：YJ6…"}]},"run":"4d12bc15"}` |
| **pass** | dedupe: resubmitting the same commandId returns the first turn and sends nothing (journal and cloud both show one message) | `{"cloudUserMessages":1,"journalPrompts":1,"sameTurn":true,"turnId":"bbd95905"}` |
| **pass** | restart with a relative --config-dir from a different cwd + sessions.load: same ACP session, same remote run, journal records session_resumed, no process leaked | `{"run":"4d12bc15","sameSession":true,"sessionResumed":true}` |
| **pass** | turn 2 after restart: reply is exactly the remembered token | `{"events":["user_prompt","agent_message_chunk","turn_completed"],"expected":"YJ6RDFNG","reply":"YJ6RDFNG","seconds":8.47}` |
| **pass** | turn 2: same remote run, exactly two user messages on the cloud, no duplicates | `{"cloud":{"composer":"idle","managerMessages":[{"status":"succeeded","text":"收到","userError":""},{"status":"succeeded","text":"YJ6RDFNG","userError":""}],"managerRunning":false,"userMessages":[{"chars":60,"starts":"请记住这个字符串：YJ6…"},{"chars":14,"starts":"刚才让你记住的字符串是什…"}]},"run":"4d12bc15"}` |
| **pass** | cancel: turns.cancel stops the running reply; journal ends with exactly one turn_cancelled; cloud shows the reply cancelled and the manager idle | `{"cancelAckOK":true,"cancelAckTurnMatches":true,"cancelledTurn":"ea076210","cloud":{"composer":"idle","managerMessages":[{"status":"succeeded","text":"收到","userError":""},{"status":"succeeded","text":"YJ6RDFNG","userError":""},{"status":"cancelled","text":"","userError":""}],"managerRunning":false,"userMessages":[{"chars":60,"starts":"请记住这个字符串：YJ6…"},{"chars":14,"starts":"刚才让你记住的字符串是什…"},{"chars":55,"starts":"请写一篇不少于 3000…"}]},"cloudReadsUntilSettled":1,"events":["user_prompt","turn_cancelled"],"partialReplyChars":0,"seconds":3.677}` |
| **pass** | after cancel: the same conversation keeps working | `{"cloud":{"composer":"idle","managerMessages":[{"status":"succeeded","text":"收到","userError":""},{"status":"succeeded","text":"YJ6RDFNG","userError":""},{"status":"cancelled","text":"","userError":""},{"status":"succeeded","text":"继续","userError":""}],"managerRunning":false,"userMessages":[{"chars":60,"starts":"请记住这个字符串：YJ6…"},{"chars":14,"starts":"刚才让你记住的字符串是什…"},{"chars":55,"starts":"请写一篇不少于 3000…"},{"chars":9,"starts":"只回复两个字：继续"}]},"events":["user_prompt","agent_message_chunk","turn_completed"],"reply":"继续","seconds":9.05}` |
| **pass** | unknown factory: sessions.spawn is refused with islo_factory_denied and no session row survives | `{"mentionsFactoryDenied":true,"sessionsAfter":0,"spawnErrorCode":"spawn_failed"}` |

