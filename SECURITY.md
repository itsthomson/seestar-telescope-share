# Security and telescope safety

Use **Security → Report a vulnerability** on GitHub for private reports. If that option is unavailable, open a generic issue asking the maintainer to enable private reporting. Leave all vulnerability details out of the issue.

Include the affected revision, expected behavior, potential impact and a minimal simulator reproduction in the private report. Remove keys, cookies, passwords, device identifiers, personal information, photographs and production logs.

Please test only against your own local simulator. Never test against a hosted observatory, gateway or telescope. Report concerns about control ownership, stale safety data, duplicate commands or a possible exposure of saved images privately.

For operators, isolate production secrets and storage from forks, builds and previews. Revoke any exposed credentials immediately and preserve evidence privately. Only the owner may authorize deployment or a recorded hardware acceptance run.
