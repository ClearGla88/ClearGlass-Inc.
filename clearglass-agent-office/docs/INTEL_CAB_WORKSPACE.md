# Intel Cab workspace pilot

This is an opt-in local POSIX text workspace, not general filesystem access.
An owner creates a fresh private directory, chmod 0700, and a regular marker
file named `.clearglass-station-workspace` containing `clearglass-intel-v1`.
Set OFFICE_INTEL_WORKSPACE to its absolute path in the private launcher
environment. Never select a repository, home directory, or shared mount.
The configured root and its ancestors must be controlled by the trusted owner.
No agents may run host processes or mount the directory during this pilot.

Grant the station in read-only or read-write mode. A matching station.intel_files
tool and the existing docs permission must also be granted. Each agent is confined
to its own flat namespace; filenames allow txt, md, json and csv only, 64 KiB max.
Descriptor-based no-follow operations reject symlinks/hardlinks and nonregular
files. Read/write actions pass the existing governed executor; writes snapshot
previous and new content under the agent's private .versions directory before
atomic replacement. Receipt hashes and version identifiers allow owner recovery
by trusted local file operations. No delete action or automated restore is exposed.
No file content leaves the host through this adapter.

This does not establish a container sandbox, arbitrary nested path safety, a
history UI, storage quota, tamper-evident version archive, or live kill guarantee.
Never expose the local API publicly. Use temporary fixture directories for tests.
