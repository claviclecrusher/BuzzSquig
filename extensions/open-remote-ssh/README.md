# Remote - SSH

Opens folders on other machines over SSH. This is [Open Remote - SSH](https://github.com/jeanp413/open-remote-ssh) 0.6.2 by jeanp413 (MIT, see `LICENSE.txt`), changed for BuzzSquig and built into it, so nothing has to be installed. Its version number starts with 100 so that a copy from an extension registry never replaces it.

## Requirements of the SSH host

- x64 or arm64 Linux with glibc 2.28 and libstdc++ 3.4.25 or later: Debian 10, Ubuntu 18.10, RHEL 8 or later.
- `bash`, `tar`, and `AllowTcpForwarding yes` in the configuration of the SSH server (the default).
- Internet access is not needed: when the host cannot download the server, the editor downloads it and copies it there.

## Use

1. Press `F1` and run `Remote-SSH: Connect to Host...`.
2. Type `user@host`, or choose a host from the SSH configuration file (`~/.ssh/config`, on Windows `C:\Users\<you>\.ssh\config`).
3. The first connection installs the server in `~/.buzzsquig-server` on the host.

`Remote-SSH: Open SSH Configuration File...` opens the configuration. An example:

```
Host lab
    HostName 192.0.2.10
    User me
    IdentityFile ~/.ssh/id_ed25519
```

## Dropped connections

The window reconnects by itself, and terminals keep running on the host meanwhile. Passwords and unlocked keys stay in memory until the window closes, so they are not asked again. A connection counts as dead when four keepalive messages, 15 seconds apart, get no answer; `ServerAliveInterval` and `ServerAliveCountMax` in the SSH configuration change that.

When something fails, `Remote-SSH: Show Log` has the details.

## End-to-end test

`test/e2e/run.mts` connects the built editor to a real SSH server. Its first comment lists the arguments, and `.github/workflows/buzzsquig-build.yml` runs it on Windows.
