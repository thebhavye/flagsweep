#!/bin/sh
# Step 1 in one call: will the code measure an experiment on <flag>?
# Usage: sh check.sh <flag> <event>     (run from the repository root)
# Prints one line per read of the flag, where the event is tracked, and the
# values the code compares with. Exit 1 if anything needs fixing first.
flag=$1; event=$2
[ -n "$flag" ] && [ -n "$event" ] || { echo "usage: sh check.sh <flag> <event>"; exit 2; }

records='getExperimentFlag|useExperiment|get_experiment_flag|trackExposureEvent|track_exposure_event|FlagsmithExposureHook'
silent='getValue|getFeatureValue|hasFeature|isFeatureEnabled|get_feature_value|is_feature_enabled|get[A-Z][a-z]*Value|get_[a-z]+_value|use[A-Z][A-Za-z]*Flag[A-Za-z]*'
set -f   # $skip is split into pathspecs, never expanded as globs
skip=':!*.md :!*.json :!*.lock :!*node_modules/* :!dist/* :!vendor/* :!*test* :!.claude/* :!*.sh'
# The hook counts only where it's attached to a client, not where it's merely named.
hooked=$(git grep -lE '(addHooks?|hooks)\b.*FlagsmithExposureHook|new FlagsmithExposureHook' -- $skip 2>/dev/null | head -1)

fix=0
echo "reads of $flag:"
git grep -n -E "['\"]$flag['\"]" -- $skip 2>/dev/null > /tmp/fsw-reads.$$
while IFS= read -r hit; do
  file=${hit%%:*}; rest=${hit#*:}; line=${rest%%:*}; text=${rest#*:}
  # The call that reads it is on the line or up to 2 lines before.
  from=$((line > 2 ? line - 2 : 1))
  around=$(sed -n "${from},${line}p" "$file")
  call=$(printf '%s' "$around" | grep -oE "($records|$silent)" | tail -1)
  if printf '%s' "$call" | grep -qE "^($records)$"; then
    echo "  OK   $file:$line  $call records an exposure"
  elif [ -n "$call" ] && [ -n "$hooked" ] && printf '%s' "$call" | grep -qE '^get[A-Z][a-z]*Value$'; then
    echo "  OK   $file:$line  $call (OpenFeature with FlagsmithExposureHook, $hooked)"
  elif [ -n "$call" ]; then
    echo "  FIX  $file:$line  $call records no exposure: use the recording call (reference.md)"; fix=$((fix + 1))
  else
    echo "  ?    $file:$line  $(printf '%s' "$text" | sed 's/^[[:space:]]*//' | cut -c1-80)"
  fi
done < /tmp/fsw-reads.$$
[ -s /tmp/fsw-reads.$$ ] || { echo "  none: the code never reads $flag"; fix=$((fix + 1)); }

echo "event $event:"
# trackEvent('<event>') or a wrapper around it, such as track('<event>', user).
ev=$(git grep -n -E "[A-Za-z_.]*([Tt]rack|[Ee]vent)[A-Za-z_]*\(\s*['\"]$event['\"]" -- $skip 2>/dev/null | cut -d: -f1,2)
if [ -n "$ev" ]; then printf '%s\n' "$ev" | head -5 | sed 's/^/  OK   /'; else echo "  FIX  never tracked: add trackEvent('$event') where the conversion happens"; fix=$((fix + 1)); fi
rm -f /tmp/fsw-reads.$$

echo "SDK setup:"
# Server SDKs (Node, Python) send events only with enableEvents / enable_events,
# and to Flagsmith Cloud unless an events URL is set: on self-hosted, the
# experiment would then count nobody.
setup=0
for hit in $(git grep -n -E 'new Flagsmith\s*\(|(^|[^.A-Za-z])Flagsmith\s*\(\s*(environment_key|api_url|\*\*|$)' -- $skip 2>/dev/null | cut -d: -f1,2); do
  file=${hit%%:*}; line=${hit#*:}
  block=$(sed -n "${line},$((line + 15))p" "$file" | sed '/^[[:space:]]*})\{0,1\};\{0,1\}[[:space:]]*$/q')
  if ! printf '%s' "$block" | grep -qE 'enableEvents\s*:\s*true|enable_events\s*=\s*True'; then
    # Events off only matters where this client's code records exposures or conversions.
    git grep -qE '(getExperimentFlag|trackEvent|trackExposureEvent|get_experiment_flag|track_event|track_exposure_event)\(' -- "$(dirname "$file")" $skip 2>/dev/null || continue
    echo "  FIX  $file:$line  events off: getExperimentFlag()/trackEvent() throw; add enableEvents: true (Python: enable_events=True)"; setup=$((setup + 1))
  elif printf '%s' "$block" | grep -qE 'api_?[Uu]rl' && ! printf '%s' "$block" | grep -qE 'flagsmith\.com|eventsApiUrl|events_api_url|event_processor_config'; then
    echo "  FIX  $file:$line  self-hosted? events go to Flagsmith Cloud: set eventProcessorConfig.eventsApiUrl (Python: EventProcessorConfig(events_api_url=...)) to <host>/api/"; setup=$((setup + 1))
  fi
done
# An identity made up per call re-buckets returning visitors.
rand='Math\.random\(|randomUUID\(|uuidv4\(|uuid4\(|nanoid\('
for hit in $(git grep -n -E "(getExperimentFlag|get_experiment_flag|flagsmith\.identify)\(" -- $skip 2>/dev/null | cut -d: -f1,2); do
  file=${hit%%:*}; line=${hit#*:}
  text=$(sed -n "${line}p" "$file")
  id=$(printf '%s' "$text" | sed -nE 's/.*(getExperimentFlag|get_experiment_flag)\([^,]*,[[:space:]]*([A-Za-z_$][A-Za-z0-9_$.]*)[[:space:]]*[,)].*/\2/p')
  src=$text
  [ -n "$id" ] && src=$(sed -n "1,${line}p" "$file" | grep -E "\b${id}\s*=[^=]" | tail -1)
  if printf '%s' "$src" | grep -qE "$rand" && ! printf '%s' "$src" | grep -qE '\?\?|\|\||\bor\b|cookie|[Ss]torage|session'; then
    echo "  FIX  $file:$line  identity made up per call: returning visitors land in a new bucket; use a stored id"; setup=$((setup + 1))
  fi
done
[ $setup -eq 0 ] && echo "  OK"
fix=$((fix + setup))
if [ $fix -eq 0 ]; then echo "verdict: ready"; else echo "verdict: $fix to fix before starting"; exit 1; fi
