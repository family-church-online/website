#!/usr/bin/env bash
# Living Waters tokens: change a level, add a person, switch a token off.
cd "$(dirname "$(readlink -f "$0")")/.." || exit 1
T="Living Waters tokens"

err() { zenity --error --title="$T" --width=520 --no-markup --text="$1"; }
sql() { npx wrangler d1 execute living-waters --remote --config wrangler.jsonc --json --command "$1"; }
run() { local o; o=$(sql "$1" 2>&1) || { err "The database did not accept that:
$(tail -c 600 <<<"$o")"; return 1; }; }

# one line per value: id, name, level, state
rows() {
  sql "SELECT rowid AS id, leader_name, access, revoked FROM leader_tokens ORDER BY leader_name" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const r of JSON.parse(s.slice(s.indexOf("[")))[0].results)console.log([r.id,String(r.leader_name).replace(/\s+/g," "),r.access,r.revoked?"off":"active"].join("\n"))})'
}
pick_person() {
  local list; list=$(rows) || { err "Could not read the tokens."; return 1; }
  [ -n "$list" ] || { err "There are no tokens yet. Use Add a person."; return 1; }
  mapfile -t R <<<"$list"
  zenity --list --title="$T" --text="$1" --width=560 --height=380 \
    --column=id --column=Name --column=Level --column=State --hide-column=1 --print-column=1 "${R[@]}"
}
pick_level() {
  zenity --list --title="$T" --text="Which level?" --width=560 --height=260 --column=Level --column="Can do" \
    read "Search and read sermons" draft "Also make 489 drafts" publish "Also publish to the 489 site"
}

while :; do
  a=$(zenity --list --title="$T" --text="What would you like to do?" --width=420 --height=280 --column=Action \
    "Change a level" "Add a person" "Switch a token off" "Done") || exit 0
  case "$a" in
    "Change a level")
      id=$(pick_person "Whose level?") && [ -n "$id" ] || continue
      lv=$(pick_level) && [ -n "$lv" ] || continue
      run "UPDATE leader_tokens SET access = '$lv' WHERE rowid = ${id%%|*}" && zenity --info --title="$T" --text="Level set to $lv." ;;
    "Add a person")
      name=$(zenity --entry --title="$T" --text="Their name") && [ -n "$name" ] || continue
      lv=$(pick_level) && [ -n "$lv" ] || continue
      tok=$(openssl rand -hex 32) || continue
      run "INSERT INTO leader_tokens (token, leader_name, access) VALUES ('$tok', '${name//\'/\'\'}', '$lv')" || continue
      zenity --entry --title="$T" --width=640 --text="Copy this and send it privately. It is not shown again.
They paste it under Request headers, header name Authorization." --entry-text="Bearer $tok" >/dev/null ;;
    "Switch a token off")
      id=$(pick_person "Whose token?") && [ -n "$id" ] || continue
      zenity --question --title="$T" --text="Switch this token off? That person loses access." || continue
      run "UPDATE leader_tokens SET revoked = 1 WHERE rowid = ${id%%|*}" && zenity --info --title="$T" --text="Switched off." ;;
    *) exit 0 ;;
  esac
done
