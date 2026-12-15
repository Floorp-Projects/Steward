# Steward operator login on the VPS

Install devin-auth.sh as /etc/floorp-steward/devin, owned by root with mode
0700. The operator runs the login interactively over a verified SSH connection:

    sudo /etc/floorp-steward/devin login

Use the Floorp Projects account. Complete the official CLI flow in the
operator's own terminal. Never put the login response in a command argument,
repository, session transcript or chat. The 15-minute limit is for the
interactive command. It does not set the lifetime of the account grant.

The service runs the installed CLI with a dynamic user and a persistent systemd
state directory named steward-devin (0700). XDG_DATA_HOME points to that
directory. HOME, temporary files and the working directory use a private tmpfs.
The preflight and issue workers do not inherit the state directory.
Authentication of this operator profile is separate from permission to submit a
prompt.

Each invocation resolves the three configured destinations again and mounts a
generated hosts file. The systemd IP rules allow only the resolved public IPv4
addresses for this unit. These are address controls, not hostname or port
filtering. CDN addresses can be shared. No public listener or host firewall
change is needed. Use the connectivity command for TLS checks and check for CLI
version diagnostics. An HTTP 404 on an API root is not evidence of login.

After login, check auth status in a separate invocation. An exit code of zero
alone is inconclusive. Keep output private. If a provider changes endpoints,
confirm the required hosts before changing the allowlist. Do not share the
persistent directory with an issue checkout, the GitHub receiver or another
worker. No real prompts are issued by this wrapper.
