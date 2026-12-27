# Changelog

## 2026-12-27

- Compile tools with Bun `--aot --trim` for faster startup and smaller binaries. Bun 1.5.0 is now required; run `bun upgrade` before the next bootstrap.

## 2026-11-02

- Add optional native zsh bytecode maintenance, repeatable startup profiling, and regression tests. Keep plugins and completion security checks enabled.
- Make the linker install guarded noninteractive Claude Code/Codex options in `~/.zshenv` without duplicate lines or changes to interactive shell options.
