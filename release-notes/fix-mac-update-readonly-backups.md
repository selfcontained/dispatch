Fix Mac updates failing when update protection encounters read-only files, including Git pack files. Completed update cleanup now also handles read-only directories.

Ignore verified stale sockets and FIFOs during update backups. Failed preparation now withdraws the installer, restores the old server, and clears the attempt so updates can be retried. Restart failures retain recovery information and show the error.

Stop automatic attempts for a version whose update preparation failed. The error stays visible until you retry or a different version is offered. Busy agents still defer updates on the existing retry schedule.

Keep agent resume intent through a failed server restart. Agents stopped by the
update resume when the server next becomes ready, while later user actions win.
A healthy Start Server also clears the recovery latch so Check for Updates works
again, keeping the failed-update message and automatic retry stop.
