<img src="assets/icon.png" width="96" alt="">

# VTS-Fidget

[中文](README.md) | English

A VTube Studio plugin. It watches 1 to 3 parameters and, when your conditions are met, triggers a hotkey, turns on an expression, drops in an item, or overrides a parameter. You don't have to work out thresholds yourself: do the motion three times and it finds them.

The app and its installer come in English and Chinese. The first time you open it, it follows your Windows language. The **中文** / **English** button in the top left switches at any time.

## Getting started

1. Download `VTS-Fidget-Setup-<version>.exe` from [Releases](https://github.com/SodaSolas/VTS-Fidget/releases/latest) and install it. No administrator rights needed. If you'd rather not install anything, download `VTS-Fidget.exe`, put it in its own folder and double-click it. 64-bit Windows 10 and 11 only.
2. In VTube Studio's settings, turn on the plugin API. The default port is 8001.
3. Open VTS-Fidget. Your browser shows the settings page at `http://localhost:8787`. The plugin itself runs in the system tray, so you can close the page. Double-click the tray icon to open it again, or right-click it to quit.
4. The first time you open it, a guide at the top of the page walks you through connecting, making a rule, choosing what it triggers and trying it once. Each step moves on when you've actually done it. **Skip guide** hides it, and **Settings → Show the guide again** brings it back.
5. When VTube Studio asks whether to allow the plugin, click Allow. Changes to rules are saved automatically.

The program is signed with a self-signed certificate (`CN=Saisaki`), which Windows doesn't recognise. It may stop you the first time you install or run it; click "More info", then "Run anyway".

To run from source, install Node.js 22 or later and double-click `start.bat`. `npm run demo` shows the interface without VTube Studio.

## Updates

VTS-Fidget checks GitHub for a new version at startup and every 12 hours, and shows a notice in the top left when there is one. Nothing is downloaded until you click **Update**. It then installs and reopens in about ten seconds, keeping your rules and authorization. Rules don't work during those ten seconds, so don't update in the middle of a stream. To stop the checks, turn off **Check for new versions automatically** in the settings.

If Windows is set to use a proxy, checks and downloads go through it. Version 1.1.0 doesn't have this feature, so you need to install a newer version by hand once.

## If something goes wrong

In the settings, click **Export log** and send the text file to the author, or post it in [Issues](https://github.com/SodaSolas/VTS-Fidget/issues) (which are public). It contains your Windows version, rules, model name, hotkey names, the range of each parameter over the last five minutes, and the last minute of values for the parameters your rules use. Your authorization token and Windows user name are left out, and the plugin never uploads the log itself. If the page won't open, the log is in `data/log.txt` next to the program.

To look at a log someone sent you, click **Open log** in the settings. It shows the curves for the last minute before the export and how often each rule would trigger. Drag the thresholds until you're happy, click **Export the adjusted rules** and send the text back for them to import. Opening a log never changes your own rules.

## Recording a motion

Click **Record a motion**. It takes about 19 seconds: relax for a few seconds, talking and blinking as usual, then follow the prompts and do the motion three times. VTS-Fidget compares the two parts and suggests the conditions, the thresholds and how long they must hold. It then replays the recording and tells you how many times it recognised the motion and how many times it fired by mistake.

- If only one eye moved, it adds "the other eye must stay open", so closing both eyes doesn't count as a wink.
- If you recorded a controller button, the rule triggers as soon as you press it, with no hold time or cooldown, and fades are cut to 0.05 seconds, so rapid presses aren't missed.
- On the result page you can tick other parameters or drag the thresholds, and the score updates right away.
- Recorded rules have **Adapt** turned on, so small changes take care of themselves. After a new camera or a big change, open the rule and record again. Its actions stay as they are.

## Rules

**Conditions** can use input parameters (face tracking, mouse, microphone, custom parameters), Live2D parameters (what the model actually outputs), or whether a face is detected. With several conditions, choose whether all must be met, any one is enough, or they must be met in order, such as tilting your head and then opening your mouth. With three conditions you can mix "and" and "or". The two joined by the bracket on the left count as one group, for example left eye closed and [mouth open or head tilted]. To move the bracket, choose "every group below is met" or "any group below is met" next to **When**.

| Setting | What it does |
| --- | --- |
| Margin | Once a condition is met, the value has to go back past the threshold by this much before it stops counting. Prevents flickering around the threshold. If it is too large for the condition to ever let go, a warning appears below the condition |
| Only if not | Reverses the condition: it's met only while this isn't happening, such as mouth open and head not tilted. Never met while the parameter has no data. In a sequence, the step counts when it stops happening again |
| Hold for | How long the conditions must hold. About 200 ms on a left or right eye filters out normal blinks |
| Do it … × to trigger | For example, blinking twice. You have to release between repeats, and you can set the longest gap allowed |
| Stay active at least | The shortest time a rule stays active once triggered, even if the conditions are no longer met |
| Don’t end while any condition is still met | Available with two or more conditions. For example, the rule triggers when your head is tilted and your mouth is open. Close your mouth and it stays active while your head is still tilted. It ends when neither is met |
| Cooldown | How long after ending before the rule can trigger again |
| Adapt | Follows changes in lighting and posture. Watches how you usually look over the last two minutes and slowly moves the thresholds along, by at most half the distance between your usual level and the threshold. It only watches for the first 20 seconds after connecting. Off by default for rules you build yourself and rules from older versions. Leave it off for poses you hold for minutes |

The line under these settings, "Would have fired in the last…", shows how often the rule would have fired in the last five minutes. It replays the rule on what was recorded, so you can see right away whether a new threshold causes false triggers.

**Actions**

- **Trigger hotkey**: triggers once when the conditions are met. For hotkeys that toggle something, you can have it trigger again when the conditions end. Item scenes are hotkeys in VTube Studio too; search for "item scene" to find them.
- **Turn on expression**: on when the conditions are met, off when they end. More reliable than a toggle hotkey, because it can't get out of step.
- **Drop in item**: adds one item when the conditions are met and removes it when they end. Items you added yourself are left alone.
- **Write parameter**: keeps changing a parameter while the rule is active. "Set to" replaces the tracked value; "add" adds to it.

**Import and export** are in the settings. **Export rules** gives you a piece of text: click **Copy**, send it, and the other person pastes it under **Import rules**. You can export just one rule, or save a file instead. Imported rules are added after your own and never overwrite them. Imported hotkeys are matched to the current model by name. Any that can't be matched have to be chosen again.

## Controlling a Live2D parameter directly

VTube Studio's API only lets plugins write input parameters, not Live2D parameters such as `ParamCheek`. To get around that:

1. In an action's parameter list, choose **New custom parameter…** and create one, for example `CheekPink`.
2. In VTube Studio's model settings, add a parameter mapping with `CheekPink` as the input and `ParamCheek` as the output.

## Good to know

- A rule can't watch and write the same input parameter, because it would trigger itself. Rules that write each other's condition parameters can loop as well, and the program doesn't stop that.
- When several rules set the same parameter, the one higher in the list wins.
- If you "add" to a custom parameter that nothing else is writing, VTube Studio starts from 0, not from the default value.
- Only one plugin can override a parameter at a time. If another plugin has it, the log says so.
- To trigger something when you leave the camera, such as a standby expression, choose **Standby** when you create a rule, or pick **No face detected** as the condition. By default it counts after 3 seconds and ends as soon as you're back. If other software feeds in tracking through the API, no face means the face parameters haven't moved for 3 seconds.
- Rules pause when your face is lost, except those that use **No face detected**. You can turn this off in the settings. If no face has been seen since connecting, rules don't pause, so mouse-only, microphone-only or API-fed setups work. If you turn the camera off partway and switch to the mouse, click **Reconnect** in the settings.
- Revoking the plugin's permission in VTube Studio also deletes the custom parameters it created.

Settings are in `data/config.json` next to the program, and the authorization token is in `data/token.txt`. Don't share the token. The installer's default location is `%LOCALAPPDATA%\Programs\VTS-Fidget`. Upgrading keeps this data, and uninstalling asks whether to delete it.

## Development

`npm test` runs the tests. `npm install && npm run build` builds `dist/VTS-Fidget.exe`, and `npm run build:setup` also makes the installer (needs [Inno Setup 6](https://jrsoftware.org/isinfo.php)). Builds are signed if the Windows certificate store has a `CN=Saisaki` code-signing certificate, and left unsigned otherwise. When publishing, upload `update.json` from `dist` together with both exe files; without it, older versions won't see the update. English text for the page is in `public/en.js`; the tests fail if a sentence is missing there.

## Author

[Saisaki](https://github.com/SodaSolas)

## License

[MIT](LICENSE). The released program includes Node.js. Its license is in `NODE-LICENSE.txt` in the install folder, or in the [Node.js repository](https://github.com/nodejs/node/blob/main/LICENSE).
