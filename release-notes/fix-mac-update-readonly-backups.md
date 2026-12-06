Fix Mac updates failing when update protection encounters read-only files, including Git pack files. Completed update cleanup now also handles read-only directories.

Ignore verified stale sockets and FIFOs during update backups. Failed preparation now withdraws the installer, restores the old server, and clears the attempt so updates can be retried. Restart failures retain recovery information and show the error.
