# Dockge web console defaults
# Sourced from /etc/bash.bashrc for interactive shells started by the
# MainTerminal (see docker/Base.Dockerfile).

# Line editing + programmable completion are only meaningful in an
# interactive shell; guard the rest of the file accordingly.
if [ -n "$PS1" ] && ! shopt -oq posix; then
    # System-wide bash-completion (lazy-loads per-command completions from
    # /usr/share/bash-completion/completions, incl. docker from docker-ce-cli)
    if [ -f /usr/share/bash-completion/bash_completion ]; then
        . /usr/share/bash-completion/bash_completion
    fi

    # Prompt: user@dockge: cwd (colored, respects exit status of last cmd)
    PS1='\[\e[1;36m\]\u@dockge\[\e[0m\]:\[\e[1;32m\]\w\[\e[0m\]\$ '

    # Completion UX: list ambiguous candidates on the FIRST Tab instead of
    # ringing a silent bell (a cold shell needs two tabs without this).
    bind 'set show-all-if-ambiguous on' 2>/dev/null
    bind 'set show-all-if-unmodified on' 2>/dev/null
    bind 'set colored-completion-prefix on' 2>/dev/null

    # Compose shortcuts
    alias dc="docker compose"
    alias dps="docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'"
fi
