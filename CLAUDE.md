@AGENTS.md

## Claude Code specifics

- The permission policy above is enforced by the PreToolUse hook in
  `.claude/settings.json` (`/hooks` shows it). If the hook blocks a call, don't work
  around it: no other shell commands, no other file paths. Tell the user which
  policy key would allow it.
- When the hook asks, the user sees the prompt. Say in one line what you are about
  to do and why before the call.
- Run mdt with `.\mdt.cmd` (PowerShell) or `./mdt.sh` (Git Bash). Don't call podman
  by hand with `/container/paths` from Git Bash (MSYS rewrites them).
- Commands are `mdt <namespace> <command>` (`mobile`, `device`, `browser`, `manage`, `rest`);
  `mdt help <namespace>` lists them.
- Builds (`mdt mobile build`) take about 30 s (release) or 70 s (debug); run them in the
  background when you have other work.
- Screenshots: `mdt device screenshot` / `mdt browser screenshot` print a PNG path; open it with the Read tool to see it.

## Skills

- `mdt-setup`: new project from the template, OOTB/CUSTOMIZED imports, prerequisites
- `mdt-upgrade`: new IBM release, three-way merge into CUSTOMIZED, resolving conflicts
- `mdt-framework`: finding and changing framework behavior in Mobile/Framework/CUSTOMIZED
- `mdt-device`: build, push, deploy, reload, DevTools debugging, backup/restore on Android
- `mdt-test`: drive the app on the device or in `mdt browser` to verify a change (tap, type, wait, state, console, network)
- `mdt-release`: package, upload to Maximo, Configuration-app source zip, patched image
