# Where Lean runs

Leanify compiles in an existing **Lean 4 project that depends on Mathlib**. If you do not have one:

```
curl https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh -sSf | sh
lake new mathproject math
cd mathproject
lake exe cache get
```

**On this computer:** pick the project folder. Mathlib needs several GB of RAM to load. The first compile after a restart is slow, and later ones are quicker.

**On another machine (recommended for laptops):** any machine you can reach with `ssh` *without a password prompt*, which in practice means key-based login. Leanify sends each Lean file over the ssh connection itself, so no scp or file sharing is needed. It writes files only into one subfolder of the project (`leanify.runner.subdir`) and deletes them after each compile.

On Windows, use the built-in OpenSSH client (`C:\Windows\System32\OpenSSH\ssh.exe`) so that your ssh-agent keys are found.
