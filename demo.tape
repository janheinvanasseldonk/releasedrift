# Record with VHS: GITHUB_TOKEN=$(gh auth token) vhs demo.tape
# Uses a small manual map and hides Homebrew, so the recording does not show a local inventory.
Output demo.gif
Set Shell "bash"
Set Width 1200
Set Height 720
Set FontSize 18
Set Padding 28
Set TypingSpeed 85ms

Hide
Type "npm run build >/dev/null && printf 'gh: cli/cli@v2.0.0\njpeg-turbo: libjpeg-turbo/libjpeg-turbo@3.2.1\nlz4: lz4/lz4@v1.10.0\nada-url: ada-url/ada@v3.4.2\novhcloud-cli: ovh/ovhcloud-cli@v0.15.0\n' > demo-map.yml"
Enter
Type `N=$(command -v node); alias releasedrift="$N $PWD/dist/cli.js"; export PS1='$ ' PATH=/usr/bin:/bin RELEASEDRIFT_HOME=.demo-state; rm -rf .demo-state; clear`
Enter
Sleep 5s
Show

Sleep 1s
Type "releasedrift --map demo-map.yml"
Sleep 800ms
Enter
# Wait for the scan, then give people time to read the result before answering.
Wait+Screen@60s /Save these/
Sleep 5s
Type "y"
Sleep 800ms
Enter
Wait+Screen@10s /It exits 1/
Sleep 6s
Type "clear"
Enter
Sleep 500ms
Type "releasedrift --map demo-map.yml --explain jpeg-turbo"
Sleep 800ms
Enter
Wait+Screen@60s /Not checked/
# Hold the last screen long enough to read before the GIF loops.
Sleep 10s

Hide
Type "rm -rf demo-map.yml .demo-state"
Enter
