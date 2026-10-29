# term.hut shell integration for bash (hut-core shell_integration.rs).
# Written by term.hut; edits are overwritten.
#
# bash ran this as its --rcfile, which a login bash would ignore, so the
# startup files a login bash reads are read here, as it would.
__th_si_on=$TERM_HUT_SHELL_INTEGRATION
unset TERM_HUT_SHELL_INTEGRATION
if [ -r /etc/profile ]; then . /etc/profile; fi
for __th_si_f in ~/.bash_profile ~/.bash_login ~/.profile; do
  if [ -r "$__th_si_f" ]; then . "$__th_si_f"; break; fi
done
unset __th_si_f

# A prompt that already marks itself is left alone.
if [[ -n $__th_si_on && $- == *i* && $PS1 != *133\;* && $PROMPT_COMMAND != *133\;* ]]; then
  __th_si_osc() { builtin printf '\e]%s\a' "$1"; }
  __th_si_ran=0
  # Set as the prompt is finished (__th_si_prompt, last in PROMPT_COMMAND)
  # and cleared by the first thing that runs after it, so the DEBUG trap
  # marks C once per command line and never for PROMPT_COMMAND's own parts.
  __th_si_ready=0
  __th_si_preexec() {
    [[ $__th_si_ready == 1 && -z ${COMP_LINE-} ]] || return
    __th_si_ready=0
    # A bare Enter runs nothing but PROMPT_COMMAND.
    [[ $BASH_COMMAND == __th_si_precmd* ]] && return
    __th_si_ran=1
    __th_si_osc '133;C'
  }
  __th_si_precmd() {
    local st=$?
    __th_si_ready=0
    [[ $__th_si_ran == 1 ]] && __th_si_osc "133;D;$st"
    __th_si_ran=0
    __th_si_osc "7;file://$HOSTNAME$PWD"
    __th_si_osc '133;A'
  }
  __th_si_prompt() {
    [[ $PS1 == *'133;B'* ]] || PS1="$PS1"'\[\e]133;B\a\]'
    __th_si_ready=1
  }
  # First, to see the command's status; last, to mark the prompt the
  # user's PROMPT_COMMAND built. Newlines rather than `;`, so a user's
  # trailing `;` is still valid. bash 5.1's array form keeps its shape.
  if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == 'declare -a'* ]]; then
    PROMPT_COMMAND=(__th_si_precmd "${PROMPT_COMMAND[@]}" __th_si_prompt)
  else
    PROMPT_COMMAND=$'__th_si_precmd\n'"${PROMPT_COMMAND-}"$'\n__th_si_prompt'
  fi
  # A DEBUG trap of the user's own (bash-preexec, say) is theirs: without
  # ours there are no C or D marks, but the prompt marks and OSC 7 stay.
  if [[ -z $(trap -p DEBUG) ]]; then
    trap '__th_si_preexec' DEBUG
  fi
fi
unset __th_si_on
