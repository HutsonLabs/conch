# term.hut shell integration for fish (hut-core shell_integration.rs).
# Written by term.hut; edits are overwritten.
#
# fish read this from vendor_conf.d because term.hut put its directory on
# XDG_DATA_DIRS. That entry comes off again here, so nothing fish or its
# children read later finds it. vendor_conf.d runs before config.fish; the
# handlers below fire from the first prompt on, and the B mark wraps
# whatever fish_prompt config.fish ended up defining.
# The go-ahead under either name: CONCH_SHELL_INTEGRATION, or the
# TERM_HUT_SHELL_INTEGRATION a launcher through 26.12.15 sets.
set -l __th_si_dir
if set -q CONCH_SHELL_INTEGRATION
    set __th_si_dir $CONCH_SHELL_INTEGRATION
else if set -q TERM_HUT_SHELL_INTEGRATION
    set __th_si_dir $TERM_HUT_SHELL_INTEGRATION
end
if set -q __th_si_dir[1]; and status is-interactive
    set -l ours $__th_si_dir/xdg
    set -e CONCH_SHELL_INTEGRATION
    set -e TERM_HUT_SHELL_INTEGRATION
    set -l rest (string split : -- "$XDG_DATA_DIRS" | string match -v -- $ours | string match -v -- '')
    if test (count $rest) -gt 0
        set -gx XDG_DATA_DIRS (string join : -- $rest)
    else
        set -e XDG_DATA_DIRS
    end

    # Inside tmux (term.hut's persistent shells) each sequence is wrapped in
    # a passthrough envelope so it reaches term.hut instead of stopping at
    # tmux, after a sequence that makes tmux draw what came before it first:
    # an erase-below from the hooks, a region reset between cursor
    # save/restore from the prompt. As the snippet in ui/src/terminals.js.
    function __th_si_osc
        if set -q TMUX
            set -l pre '\e[J'
            set -q argv[2]; and set pre $argv[2]
            printf $pre'\ePtmux;\e\e]%s\a\e\\\\' $argv[1]
        else
            printf '\e]%s\a' $argv[1]
        end
    end

    # fish 4 marks its own prompts and commands (133 A, C, D): only the cwd
    # and the end-of-prompt mark are ours to add there. Not inside tmux,
    # which keeps fish's own marks to itself.
    set -l major (string split . -- $version)[1]
    if test "$major" -lt 4; or set -q TMUX
        function __th_si_preexec --on-event fish_preexec
            set -g __th_si_ran 1
            __th_si_osc '133;C'
        end
        function __th_si_postexec --on-event fish_postexec
            set -l st $status
            if set -q __th_si_ran
                set -e __th_si_ran
                __th_si_osc "133;D;$st"
            end
        end
        function __th_si_prompt_start --on-event fish_prompt
            __th_si_osc "7;file://$hostname$PWD"
            __th_si_osc '133;A'
        end
    else
        function __th_si_prompt_start --on-event fish_prompt
            __th_si_osc "7;file://$hostname$PWD"
        end
    end

    function __th_si_wrap --on-event fish_prompt
        functions -e __th_si_wrap
        functions -q fish_prompt; or return
        functions -q __th_si_user_prompt; and return
        functions -c fish_prompt __th_si_user_prompt
        function fish_prompt
            __th_si_user_prompt
            __th_si_osc '133;B' '\e7\e[r\e8'
        end
    end
end
