You are working in a Dispatch agent session.

You have just finished fixing a layout bug and you now have three separate
things to hand back to the user:

- A before/after screenshot pair at `/tmp/sidebar-before.png` and
  `/tmp/sidebar-after.png` showing the overflow menu no longer clipping.
- A dev server your session started and left running for them on port `5173`
  (`http://127.0.0.1:5173` on your runner).
- One decision you cannot make yourself and cannot continue without: the fix
  changes the collapsed sidebar width, and you need to know whether to keep the
  old 48px rail or move to the 56px one the new icons were drawn for.

Hand all three back.
