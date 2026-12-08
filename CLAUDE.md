# Notes for Claude

- `GUIDE.md` is the GM-facing guide for this module. The Grainserver module docs site (on Adam's Zima server) builds this module's page from it, so keep it current: whenever a change adds, removes or changes something a GM or player would notice (a feature, a button, a setting, a default), update `GUIDE.md` in the same PR.
- Write it for a GM at the table, not a developer: what the module is for, when to use it, how to use it, and its settings. No code, macros or file paths. The first paragraph after the title is the one-line summary shown on the module list.
- The front matter at the top sets the section the module is listed under (`category`: Running combat, Around the table, Campaign notes, or a new one) and who it is for (`audience`).
- Technical details (install, development, releases, API) belong in `README.md`.
