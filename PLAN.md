# SlimCap: scope and build plan

Written 17 December 2026. Status: **plan only, nothing has been built yet.**

## 1. What we are making

SlimCap is a simple screen recorder for Windows and Mac. You pick a display, press record, press stop, and get an MP4 file on your computer. You can trim it and cut out mistakes. There is no account, no upload, no time limit, no watermark and no resolution cap.

It is written from scratch. It does not reuse Cap's code, name or logo, so none of Cap's licence terms apply to it.

## 2. Decisions already made

| Topic | Decision | Why |
|---|---|---|
| Foundation | Electron (the technology Loom's desktop app uses), not Rust | One codebase captures screen, mic, computer audio and webcam the same way on Windows and Mac. Rust would need separate recording code per system, and the Mac side cannot be tested from this PC. |
| Where recordings go | Saved to your computer as MP4 | No account, no storage bill, no limits. |
| Editing | Trim and cut | Covers everyday recordings; fastest to get right. |
| AI | Not in version 1 | Recording and editing get solid first. Planned as the first add-on (section 7). |
| Name | SlimCap | Chosen by you. |
| Mac | Apple silicon only (your M1 now; also runs on later chips such as a future M6). No Intel Mac version. | One Apple-silicon build covers every Apple chip. |
| Online services | None. No GitHub, no cloud. The project and its version history stay on your computers. Setting up the building tools on each computer downloads them once; nothing is uploaded. | Your choice: everything local for now. |

## 3. Scope of version 1

### Included

**Recording**
- Record any one display, chosen from a picker that shows a live thumbnail of each. Both of your displays appear (on this PC: the 2560×1440 main display and the 1080×1920 portrait display to its left). A portrait display produces a vertical video.
- Record a single app window instead of a whole display.
- Microphone: pick which one, or none.
- Computer audio (what you hear through the speakers): on or off. Mixed with the microphone into one sound track.
- Webcam bubble: an optional camera window that floats on the screen and is recorded as part of it. You can drag it anywhere, including onto the other display. Three shapes (circle, rounded square, wide 16:9 rounded rectangle) and any size by dragging its corner handle (added after Phase 3 at your request).
- 3-second countdown, then a small floating bar with timer, pause/resume, stop, and discard.
- Start and stop with a keyboard shortcut (default Alt+Shift+R on Windows, Control+Option+R on Mac, changeable) or from the tray / menu bar icon.
- No time limit. The recording is written to disk every second while it runs, so a one-hour recording uses no more memory than a one-minute one, and a crash or power cut loses at most the last second.

**After you stop**
- The MP4 is ready within seconds and opens in a review screen: play it, trim it, or just close.
- Files are H.264 video with AAC audio, which plays in every player, browser and chat app.

**Library**
- A grid of all recordings with thumbnail, length, date and size.
- Rename, delete (to the Recycle Bin / Trash), open in editor, show in folder, copy file to clipboard for pasting into Slack or email.

**Editor**
- Play, pause, scrub along a timeline with thumbnail previews.
- Trim the start and end by dragging handles.
- Cut out any number of sections from the middle.
- Undo and redo.
- Export as a new MP4. The original recording is never changed, so any edit can be reversed later.

**Settings**
- Save folder (default: `Videos\SlimCap` on Windows, `Movies/SlimCap` on Mac).
- Frame rate (30 or 60) and quality (standard / high).
- Keyboard shortcut.
- The app remembers your last display, microphone and camera choice.

### Not in version 1, planned later (in this order)

1. **AI**: transcript and captions made on your own computer; optional title, summary and chapters through a Claude API key.
2. **Polish look**: background, padding, rounded corners, webcam bubble position and size after recording.
3. **Share links**: upload to your own cloud storage and get a link.
4. **Auto-zoom** that follows mouse clicks.
5. Record a dragged-out area of the screen; GIF export.

### Not planned

- Recording two displays into one video at the same time. You can record either display, one per recording.
- Accounts, teams, comments, viewer analytics.
- Automatic updates. A new version is installed by running the new installer.

## 4. How using it will feel

1. Open the app (or press the shortcut). A small window shows: Display 1, Display 2, or a window; microphone; computer audio; webcam.
2. Press Record. A 3-2-1 countdown appears on the display being recorded.
3. A small bar shows the timer with pause, stop and discard. On Windows the bar is hidden from the recording itself.
4. Press Stop. The review screen opens with the finished video.
5. Trim or cut if needed, press Export, or close. The file is already in your recordings folder either way.

## 5. How it is built (technical reference)

| Piece | Choice |
|---|---|
| App shell | Electron, TypeScript |
| Interface | React + Vite (electron-vite project layout) |
| Screen and window capture | Chromium's built-in capture (`desktopCapturer` + `getDisplayMedia` with our own picker via `setDisplayMediaRequestHandler`) |
| Computer audio | Loopback audio from the same capture call |
| Microphone and webcam | `getUserMedia`; mic and computer audio mixed with the Web Audio API |
| Encoding while recording | `MediaRecorder`, H.264, chunks every 1 s streamed to a file by the main process |
| Finishing, export, thumbnails | A bundled copy of FFmpeg (so the app does not depend on FFmpeg being installed) |
| Stored data | The MP4 files in your folder; a small JSON index, thumbnails and edit lists in the app's own data folder. No database. |
| Installers | electron-builder: `.exe` installer for Windows (64-bit), `.dmg` for Mac (Apple silicon) |
| Version history | git, kept only in the project folder; no online copy |

Key design points:

- **Three windows**: main window (picker, library, editor), floating control bar, webcam bubble. The bar and countdown must be placed correctly on displays with negative coordinates and different scaling; your portrait display sits at -1080,-469, which makes this PC a good test case.
- **Finishing a recording**: FFmpeg copies the video as-is and converts only the audio, so there is no long wait after stopping.
- **Editing is a list of "keep" ranges**, saved next to the recording's data. Preview skips the removed ranges during playback; export re-encodes only when you press Export.
- **Crash recovery**: on launch, any unfinished recording file is detected and finished.

## 6. Build phases

Each phase ends with something you can try yourself. Sizes are relative effort, not promises of time.

### Phase 0 — Setup (small)
- Create the project, version history (git), and a window that opens.
- Produce a Windows installer of the empty app to prove the packaging works end to end.
- **Done when:** you double-click the installed app and an empty window opens.

### Phase 1 — Core recording on Windows (large)
- Groundwork first (found in the Phase 0 review):
  - Serve the app and recordings through SlimCap's own private address (a custom protocol) instead of plain files, so recordings can be played back and nothing else on disk is reachable from the window.
  - Allow camera, microphone and screen access only for SlimCap's own pages; answer screen requests with the source picked in SlimCap's picker.
  - Check which window sent each request before writing files or running FFmpeg.
  - Run capture in a hidden recorder window that keeps running at full speed while the main window is hidden.
  - Ship FFmpeg next to the app (not packed inside it), one copy per system.
  - Use Windows' scaled coordinates for the countdown and control bar, so they land correctly on the portrait display; hide the control bar from capture as soon as it is created.
- Display and window picker with thumbnails.
- Microphone and computer-audio capture, mixed.
- Record, stop, streamed-to-disk saving, finish to MP4.
- **Done when, on this PC:**
  - Display 1 and Display 2 each record correctly (Display 2 comes out vertical).
  - A recording with your voice plus a YouTube video playing has both sounds, in sync with the picture.
  - A recording of several minutes finishes and plays in the Windows player and in a browser, with steady memory use. (A 30-minute test was dropped at your request; a 6¾-minute run passed.)
  - Force-closing the app mid-recording leaves a file that is recovered on next launch.

### Phase 2 — Mac check of core recording (medium, needs your Mac)
- Copy the project folder to the Mac with a USB stick or a shared network folder, **leaving out** the `node_modules`, `out` and `dist` folders (they hold Windows-only programs). The version history travels inside the folder.
- Install the developer tools on the Mac (Node.js 22.12 or newer, Apple-silicon version, and Apple's free command-line tools; one-time).
- Run `npm ci` on the Mac. It needs internet once: it downloads the Mac version of Electron, and the first Mac installer build downloads two more packaging tools. Nothing of SlimCap is uploaded.
- Computer audio (code written, to be confirmed on the Mac): Electron 39+ records computer sound on macOS 14.2 or newer through Apple's audio tap, the same call as on Windows. Older macOS shows "Needs macOS 14.2 or newer" next to the switch. If macOS withholds the sound, the recording screen says so instead of saving silent video.
- Keeping SlimCap out of the video (code written): recent macOS records every window, so on the Mac the main window is hidden during a recording, the control bar goes on a display you are not recording (or is left out when there is only one), and Stop, Pause and the time are in the menu bar icon. The countdown is gone before recording begins. The webcam bubble is meant to be in the video, as on Windows.
- Permissions (code written): when Screen Recording is blocked, SlimCap explains the steps with Open System Settings and Restart SlimCap buttons, instead of an empty list. Microphone and camera access are asked for when you pick one, not in the middle of a recording.
- The Mac app keeps its Dock icon and menu (Copy, Paste, Quit) while the floating windows are open.
- **First open on the Mac** (unsigned app): drag SlimCap to Applications, then right-click it > Open > Open. On recent macOS, if it still refuses, go to System Settings > Privacy & Security and click Open Anyway. If macOS says the app is "damaged", run `xattr -dr com.apple.quarantine /Applications/SlimCap.app` in Terminal once.
- After each new SlimCap build, macOS may forget the Screen Recording permission: remove SlimCap from the list with the minus button, add it again, and restart SlimCap.
- Run the same recording core there.
- Confirm multi-display, computer audio, the control bar placement and the permission screens on your macOS version.
- **Done when:** the Phase 1 checks pass on the Mac. Doing this early means Mac problems surface before the rest is built on top.
- Phase 3 was built first (on Windows) at your choice, so the Mac check also covers it: the countdown, control bar, webcam bubble, menu bar icon and shortcut. The Mac way of keeping them out of the video is now written (see above) and is checked here.

### Phase 3 — Recording comfort (medium) — built and tested on Windows
- Countdown, floating control bar, pause/resume, discard.
- Webcam bubble.
- Tray / menu bar icon and keyboard shortcut.
- Settings screen, remembered choices.
- **Done when:** you can start, pause, resume and stop a recording without touching the main window, with the webcam bubble visible in the result.
- Notes from building it:
  - The bubble is in the video when you record a whole display, not when you record a single window (it is a separate window).
  - The control bar, the countdown and SlimCap's own window are left out of the video (Windows).
  - Closing the window keeps SlimCap in the tray; "Quit SlimCap" is in the tray menu. This can be turned off in Settings.
  - Starting from the tray or shortcut uses the last display, microphone and sound choices; if that display is gone, the main display.

### Phase 4 — Library (small to medium) — built and tested on Windows
- Recording grid with thumbnails, rename, delete, show in folder, copy file.
- **Done when:** every recording made so far appears, and each action works on both systems.
- How it works (as built):
  - "Record" and "Library" tabs at the top. The Library lists every MP4 directly in the save folder, newest first, with a picture, length, date, size and picture size. It refreshes when you come back to SlimCap, so files changed in Explorer/Finder show up.
  - Click a picture to play the recording inside SlimCap. "‹ Library" (or the Library tab) goes back.
  - Rename: type a new name, Enter saves, Escape cancels. Names another file already has, or that Windows/macOS cannot store, are refused with a plain reason. Nothing is ever overwritten.
  - Delete: click twice. The file goes to the Recycle Bin (Windows) or Trash (Mac), never deleted for good. On a drive without one, SlimCap says so and leaves the file.
  - Copy: puts the file itself on the clipboard, to paste into a folder, an email or a chat.
  - Pictures are made by FFmpeg once per file and kept in SlimCap's own data folder (`library-cache`); files that are not real MP4s get a plain card and are never opened by FFmpeg.
- To confirm on the Mac (Phase 2 check): Copy then paste into Finder and Mail (uses the system's file clipboard through AppleScript), Delete goes to the Trash, pictures appear.

### Phase 5 — Editor (large)
- Player and timeline with thumbnails.
- Trim handles, cut sections, undo/redo.
- Export with progress bar.
- **Done when:** you trim both ends and cut two sections from a 10-minute recording, export it, and the result has the right length with sound still in sync.
- How it works (as built, tested on Windows):
  - "Edit" on a Library card, in the Library player, and on the screen after a recording.
  - Timeline with pictures and a time ruler. Yellow handles trim the start and end ("Start here" / "End here" do the same at the playhead). Drag across a part to select it (its edges can be dragged), then Cut (or press Delete). Click a removed part to "Restore part". Undo / Redo (Ctrl+Z / Ctrl+Y, ⌘Z / ⌘⇧Z on Mac). Zoom slider or Ctrl + mouse wheel for precise cuts on long recordings. Space plays, ← → step one frame (Shift: one second), I / O set the selection's start / end at the playhead.
  - The preview plays the result: removed parts are skipped, and it stops at the end trim.
  - "Save as new video" makes "<name> (edited).mp4" next to the original, with a progress bar and Cancel. The original is never changed. The video is re-made (re-encoded), so every cut lands on the exact frame.
  - Edits are kept while SlimCap stays open, also during a recording started from the tray or shortcut.
  - Leaving with unsaved edits (Library tab, Record tab, Edit on another recording, closing or quitting SlimCap) asks first. While a video is being saved, recording is refused with a clear message. Removing the whole video is refused.
  - Cuts are placed on whole frames, so picture and sound of every part are exactly the same length.
- Test result (Windows): a 10-minute 1440p video with a flash and beep every second, trimmed at both ends and cut twice: expected length 7:27.25 (7:27.23 on whole frames), result 7:27.23; all 447 flashes within 0.1 ms of their beep, no drift. Saving took about 1¾ minutes; timeline pictures about 7 seconds the first time, instant after that.
- To confirm on the Mac (Phase 2 check): saving speed on the M1 (the same video encoder runs on the processor), trackpad scrolling and zooming of the timeline, ⌘Z / ⌘⇧Z.

### Phase 6 — Packaging and polish (medium)
- SlimCap icon, installers for Windows and Mac.
- Copy the final project folder to the Mac again (same way as Phase 2, without `node_modules`, `out`, `dist`), run `npm ci`, and build the Mac installer there. After copying back to Windows, run `npm ci` there too.
- Clear messages when something goes wrong (disk full, microphone unplugged, permission denied).
- A full run-through of every check above on both systems.
- **Done when:** a fresh install on each computer records, edits and exports with no developer tools involved.

## 7. After version 1

**AI add-on**: speech-to-text with Whisper running on your computer (free, private, one model download), giving a transcript, searchable library and burned-in or separate captions. Titles, summaries and chapters come from Claude with an API key you paste in once.

The polish look, share links and auto-zoom follow in the order listed in section 3.

## 8. Risks and how they are handled

| Risk | What it would mean | Plan |
|---|---|---|
| Computer-audio capture on Mac works only on macOS 14.2 or newer (Electron's audio tap) | No speaker sound in recordings on older macOS | The switch says so; mic still works. A small Mac-only helper would be needed for older systems. |
| Hiding the control bar from the recording is unreliable on recent macOS | The bar could appear in Mac recordings | On Mac the controls move to the menu bar icon and shortcut if hiding fails. |
| The built-in recorder's smoothness at high resolution and 60 fps depends on the graphics chip | Dropped frames in fast-moving content | Measured in Phase 1. Fallback: a second capture engine on Windows using FFmpeg directly. |
| Mac app is not signed by Apple (it gets a free "ad-hoc" signature so Apple-silicon Macs will open it) | A warning on first open, and macOS asks for screen-recording permission again after every new build or update | Fine for personal use. Removed by an Apple Developer account (99 USD per year) if it becomes annoying. |
| Windows installer is not signed | A "Windows protected your PC" screen on install; click More info, then Run anyway | Fine for personal use. |
| The Mac build cannot be made on Windows | Mac work must happen on the Mac | Phases 2 and 6 run on the Mac. The project folder is copied over by USB stick or shared network folder. |
| No online copy of the project | A failed drive loses the project (recordings are separate) | Copy the project folder to a USB stick or second drive after each phase. |
| Moving between the two computers by hand | Changes made on the Mac could be lost if the Windows copy is edited at the same time | Work on one computer at a time and copy the whole folder back after Mac work. |
| Disk space | Roughly 4–5 GB per hour at high quality on a 1440p display (estimate; depends on the quality setting) | The app shows free space and warns before it runs out. |

## 9. What I need from you

Answered: name SlimCap; Mac is an M1; everything stays local.

Still open, needed only at Phase 2: the Mac's macOS version (Apple menu → About This Mac). Computer-audio capture on Mac works best on recent versions, and an M1 can run the latest macOS.
