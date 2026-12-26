#!/usr/bin/env bash
# The sign a runner hangs while it works: which repository and which pipeline has it, in its own log.
#
# The runner calls job-started.sh and job-completed.sh around each job (ACTIONS_RUNNER_HOOK_JOB_STARTED, _COMPLETED).
# What they print goes to the log of the job on GitHub, so the sign goes through a file (.sign), which the log of the
# runner follows; .job keeps the job of the moment, for Corral. A hook that fails would fail the job: it never does.
kind="$1"
dir="${CORRAL_SIGN_DIR:-${RUNNER_WORKSPACE%/_work/*}}"
[ -n "$dir" ] && [ -d "$dir" ] || exit 0
clean() { printf '%s' "$1" | tr -d '\000-\037\177' | cut -c1-120; }
repo=$(clean "${GITHUB_REPOSITORY#*/}"); flow=$(clean "$GITHUB_WORKFLOW"); job=$(clean "$GITHUB_JOB")
ref=$(clean "${GITHUB_HEAD_REF:-$GITHUB_REF_NAME}"); who=$(clean "$GITHUB_ACTOR"); now=$(date +%s)
if [ "$kind" = started ]; then
  printf '%s\t%s\t%s\t%s\t%s\n' "$repo" "$flow" "$job" "$ref" "$now" > "$dir/.job" 2>/dev/null
  {
    # the title of the window, where the terminal shows one
    printf '\033]0;%s · %s\007' "$repo" "$flow"
    printf '\n╔══════════════════════════════════════════════════════════════\n'
    printf '║  %s\n' "$repo"
    printf '║  %s · %s  (#%s)\n' "$flow" "$job" "$(clean "$GITHUB_RUN_NUMBER")"
    printf '║  %s, %s\n' "$ref" "$who"
    printf '║  %s/%s/actions/runs/%s\n' "$GITHUB_SERVER_URL" "$(clean "$GITHUB_REPOSITORY")" "$(clean "$GITHUB_RUN_ID")"
    printf '╚══════════════════════════════════════════════════════════════\n'
  } >> "$dir/.sign" 2>/dev/null
else
  since=$(cut -f5 "$dir/.job" 2>/dev/null); took=""
  case "$since" in ''|*[!0-9]*) ;; *) s=$((now - since)); took=" after $((s / 60)) min $((s % 60)) s" ;; esac
  rm -f "$dir/.job"
  printf '\033]0;free\007── %s · %s · %s: finished%s, this runner is free\n' "$repo" "$flow" "$job" "$took" >> "$dir/.sign" 2>/dev/null
fi
exit 0
