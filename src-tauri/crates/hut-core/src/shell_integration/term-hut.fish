# term.hut shell integration for fish (hut-core shell_integration.rs).
# Written by term.hut; edits are overwritten.
#
# fish read this from vendor_conf.d because term.hut put its directory on
# XDG_DATA_DIRS. That entry comes off again here, so nothing fish or its
# children read later finds it. vendor_conf.d runs before config.fish; the
# handlers below fire from the first prompt on, and the B mark wraps
# whatever fish_prompt config.fish ended up defining.
if set -q TERM_HUT_SHELL_INTEGRATION; and status is-interactive
    set -l ours $TERM_HUT_SHELL_INTEGRATION/xdg
    set -e TERM_HUT_SHELL_INTEGRATION
    set -l rest (string split : -- "$XDG_DATA_DIRS" | string match -v -- $ours | string match -v -- '')
    if test (count $rest) -gt 0
        set -gx XDG_DATA_DIRS (string join : -- $rest)
    else
        set -e XDG_DATA_DIRS
    end

    function __th_si_osc
        printf '\e]%s\a' $argv[1]
    end

    # fish 4 marks its own prompts and commands (133 A, C, D): only the cwd
    # and the end-of-prompt mark are ours to add there.
    set -l major (string split . -- $version)[1]
    if test "$major" -lt 4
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
            __th_si_osc '133;B'
        end
    end
end
