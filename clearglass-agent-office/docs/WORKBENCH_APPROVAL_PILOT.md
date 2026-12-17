# Workbench fixed-command pilot

Owner grants alone cannot approve execution. The approval desk binds exactly the
image ID, argv, cwd and expected effect. Each request requires a new approval.
The image must be locally reviewed and present. No image pull, network, host
mount, general shell, install, sudo or arbitrary command is available.

In-flight cancellation requests are best-effort: the attached command polls
Console, Workbench status/grant and emergency stop every 100ms, kills the local
client if needed, and requests removal of the uniquely named sandbox. Creation
and cleanup have bounded client timeouts. A failure to confirm cleanup fails the
operation and requires owner investigation. Audit logs record capped output,
exit code (when known), elapsed time, cancellation reason and cleanup status.

This pilot does not prove a hard two-second stop, absolute output resource cap,
image trust, daemon isolation or a target-host sandbox. Model and external
commercial actions remain controlled separately. Do not activate Workbench
until the private host, reviewed image and measured stop test are available.
