# Run pi, claude and fern (fn) inside herdr-core, so the Herdr app, the phone and
# `hc attach` all see the same live session.
#
# - One app space per project (git root, else the current folder): reuses the
#   space of any live terminal working inside the project, else makes a new one.
# - One new tab per launch.
# - Runs the real command directly when already inside herdr-core, when not
#   attached to a terminal (scripts, pipes), and for help/version/print modes
#   and subcommands such as `pi install` or `claude mcp`.

function __hc_hex --description '32 random hex characters'
    od -An -tx1 -N16 /dev/urandom | string join '' | string replace -ra '\s' ''
end

function __hc_space_for --argument-names root --description 'Herdr space id already used for a project folder'
    hc ls --json 2>/dev/null | jq -r '.terminals[].address' | while read -l t
        hc get $t --json 2>/dev/null | jq -r --arg root $root '
            select(.labels["herdr.space"] != null)
            | select(.cwd == $root or (.cwd | startswith($root + "/")))
            | .labels["herdr.space"]'
    end | head -n1
end

function __hc_agent --description 'Run an interactive agent inside herdr-core'
    set -l prog $argv[1]
    set -l args $argv[2..-1]

    set -l subcommands
    switch $prog
        case pi
            set subcommands install remove uninstall update list config auth mcp
        case claude
            set subcommands agents attach auth auto-mode doctor gateway import install logs mcp \
                plugin plugins purge respawn rm setup-token stop kill ultrareview update upgrade
    end

    if set -q HC_TERMINAL_ID # already inside herdr-core (the app, or hc attach)
        or not command -q hc
        or not isatty stdin; or not isatty stdout
        or begin; set -q args[1]; and contains -- $args[1] $subcommands; end
        or contains -- -p $args; or contains -- --print $args
        or contains -- -h $args; or contains -- --help $args
        or contains -- -v $args; or contains -- --version $args
        command $prog $args
        return
    end

    set -l root (git rev-parse --show-toplevel 2>/dev/null; or pwd)
    set -l space (__hc_space_for $root)
    test -n "$space"; or set space sp(__hc_hex)
    set -l name $prog-(string sub -l 6 (__hc_hex))

    # herdr-core terminals don't inherit this shell's environment, so forward
    # the config-dir variables (e.g. `pit` sets PI_CODING_AGENT_DIR,
    # `fnt` FERN_PROFILE).
    set -l cmd $prog $args
    set -l forward
    for v in PI_CODING_AGENT_DIR CLAUDE_CONFIG_DIR FERN_PROFILE FERN_HOME
        set -q $v; and set -a forward "$v=$$v"
    end
    set -q forward[1]; and set cmd env $forward $cmd

    hc run --bg --keep --name $name \
        --label herdr.space=$space --label herdr.tab=tb(__hc_hex) \
        -- $cmd >/dev/null
    or return

    hc attach $name
end

function pi --description 'pi inside herdr-core'
    __hc_agent pi $argv
end

function claude --description 'claude inside herdr-core'
    __hc_agent claude $argv
end

function fn --description 'fern inside herdr-core'
    __hc_agent fn $argv
end
