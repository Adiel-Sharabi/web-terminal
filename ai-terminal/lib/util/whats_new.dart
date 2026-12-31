/// "What's new": the notes the app shows once, on the first start after an update.
///
/// SSOT: [kWhatsNew] is the only place release notes live (newest first). Every
/// version that ships must have an entry, gated by test/whats_new_test.dart, which
/// compares the newest entry with pubspec.yaml's `version:`. The running build's
/// version comes from PackageInfo (also pubspec-fed), never retyped here.
library;

class WhatsNewEntry {
  const WhatsNewEntry(this.version, this.items);

  /// `major.minor.patch` - the build number is not part of a release note.
  final String version;
  final List<String> items;
}

/// Newest first. Prepend an entry with every companion release.
const List<WhatsNewEntry> kWhatsNew = [
  WhatsNewEntry('1.175.0', [
    'In the Cloud list, sessions that finished more than a day ago are now in a closed "Finished" group. A starred one is still in Favorites, and the search finds them all.',
    'A cloud session that was archived at claude.ai now leaves the list. It is kept under "Archived" at the bottom of the Cloud list, where you can open or remove it.',
    'Removing a cloud session can also archive it at claude.ai: tick the box when asked. (The archive parts need a newer server.)',
  ]),
  WhatsNewEntry('1.174.0', [
    'Machines is now Resources. It shows how much of this week each Claude account has used, on a graph, and when it runs out or how much stays unused if the pace stays as in the last 1, 2, 3, 6 or 24 hours.',
    'It says which account new work should go to, and the pace a day that uses each one up exactly by its reset. It costs no tokens. (It needs a newer server.)',
    'The graph shows where you are now, where the pace leads, and a line where the account runs out before its reset.',
    'Every machine at a glance: can it take work, its sessions as a coloured bar, how full its memory is. The cards below have a gauge for memory, processor and each disk, side by side on an open foldable and a big screen.',
  ]),
  WhatsNewEntry('1.173.0', [
    'On an open foldable or a tablet, Now has two columns: the waiting cards on the left, and the one you pick in full on the right, with its answer box, the last reply and the work items it names.',
    'After an answer, a Next button offers the following card. Nothing moves until you tap it.',
    'Folding and unfolding keeps the card and what you typed or picked. It never sends or approves anything.',
  ]),
  WhatsNewEntry('1.172.0', [
    'When a question shows previews and there is room, two of them now stand side by side, each with its own Choose button. Choosing only marks it; Send answer still sends. With three or four options, the buttons above pick which two you see.',
    'On a foldable or tablet with the session list open, the question card has a new button with two arrows: it hides the list to make room for the comparison.',
  ]),
  WhatsNewEntry('1.171.0', [
    'On Android, the notification of a waiting question now has its answers as buttons, so you can answer from the lock screen or the cover screen without opening the app. The phone asks you to unlock it first. (It needs Android 12 or later and a newer server.)',
    'If the question was answered or changed meanwhile, nothing is sent and the notification says so. Questions with several parts, several picks or more than four options still open the app.',
  ]),
  WhatsNewEntry('1.170.0', [
    'On a foldable phone or a tablet, the session list now sits beside the session when the screen is open. The button at the top of the session hides the list, so the session gets the whole screen, and brings it back.',
    'Folding and unfolding keeps you in the same session: what you typed, where you scrolled and the Chat or Terminal view stay as they were.',
  ]),
  WhatsNewEntry('1.169.0', [
    'One click on a yellow request pop-up is now enough. Before, the click that brought the window to the front did nothing.',
    'Messages that only wait for their session to be free are no longer yellow cards. Now shows one small line with their number; tap it to see each one and to cancel it. They raise no alert and are not counted as waiting on you.',
  ]),
  WhatsNewEntry('1.168.0', [
    'A cloud session can be starred, and it then shows in Favorites with your other sessions, where you can drag it into place.',
    'A cloud session can be renamed: open it and tap the pencil at the top. The new name is used here only, not on claude.ai. (Both need a newer server.)',
  ]),
  WhatsNewEntry('1.167.1', [
    'On Android, the app now rests in the background. Before, when it was started with the screen off, it kept asking your computers for news, used battery, and Android closed it after a while.',
  ]),
  WhatsNewEntry('1.167.0', [
    'A cloud session that stopped to ask you something now says "Waiting for you" and shows the question with its options, and a button to answer it in claude.ai. A message sent from here does not answer it. When it may be waiting for you to approve a tool, it says so. (It needs a newer server.)',
    'On a cloud session, the computer\'s name is now written as "via ..." with no badge or colour stripe: the session does not run on that computer.',
    'A "Running" that was read more than 10 minutes ago now shows only when it was last read.',
  ]),
  WhatsNewEntry('1.166.0', [
    'Cloud sessions can now be kept on two computers. Each session is still one row, and it opens through whichever computer answers. If that computer goes away while you read, the chat moves to the other one.',
    'A message or a start that got no answer is never repeated through the other computer by itself: the app says so first. (It needs a newer server on both, set up to share cloud sessions.)',
  ]),
  WhatsNewEntry('1.165.1', [
    'A cloud session now shows its whole conversation. Before, a long one could fail to load, and when Claude shortened its own memory the earlier messages were gone here.',
    'The saved messages open at once. While newer ones are being fetched, or when that failed, a line at the top says when they were last updated. (It needs a newer server.)',
  ]),
  WhatsNewEntry('1.165.0', [
    'New: Claude sessions that run in the cloud. The session list has a Cloud group, and in New session you can pick "Cloud" as the server, choose a project and write what to do.',
    'A cloud session opens as a chat. You can send it messages, open it in claude.ai, or remove it from the list here. Its state is checked every few minutes, so it shows the time it was last read. (It needs a newer server with cloud sessions turned on.)',
  ]),
  WhatsNewEntry('1.164.0', [
    'The round button in Mission Control is now a + that opens New session, on every tab. Before, it opened Start work, a different form. Start work is still there where it starts from something you see: an item that is not running, or a mission\'s +.',
  ]),
  WhatsNewEntry('1.163.2', [
    'When Claude asks to close a session, the button that closes it now says Close, and one press is enough for a session that is done. The button that only puts the pop-up away says Hide. Before, that one said Close, so the request seemed to come back every time.',
    'Close anyway always ends the session. If a close really fails, the pop-up says why once. It no longer changes while your finger is on it. (It needs a newer server.)',
  ]),
  WhatsNewEntry('1.163.1', [
    'Now no longer jumps when you open it. The cards you see stay where they are; new and finished ones wait behind the "N new" button until you tap it or refresh. A notice that appears above the cards does not push them down either.',
    'In a session, "Nothing is waiting on you" now closes by itself after a second.',
  ]),
  WhatsNewEntry('1.163.0', [
    'In Settings > Quiet hours you can now "Mute everything until" a time you pick, on all your computers at once. It mutes sessions that ignore quiet hours too.',
    'In quiet hours or while muted, the desktop app raises no notifications. What still needs you when it ends is shown then; several at once become one. (It needs a newer server.)',
  ]),
  WhatsNewEntry('1.162.4', [
    'When "Claude account" cannot do something, it now says why in plain words. On a Mac it can show which account the computer is on and save it (update that computer too).',
  ]),
  WhatsNewEntry('1.162.3', [
    'On Android, swiping back now closes only what is on top. Before, with a session or a dialog open over a work item\'s page, one swipe also closed the page underneath, and the dialog stayed. A waiting request\'s pop-up is now closed first too.',
    'Pages no longer move with your finger while you swipe back; they close when you let go.',
  ]),
  WhatsNewEntry('1.162.2', [
    'When Claude asks to restart a server, the phone alert now says so. Before, it only said that a request waits.',
    'On Now, the folded title of a card that is about no session no longer ends in a stray dot.',
  ]),
  WhatsNewEntry('1.162.1', [
    'When an answer to a card cannot be sent, the card now keeps saying why, also when you answered on the full page. Before, it only came back, and the reason was gone after a few seconds.',
    'Answering while another answer to the same session is still being sent now says so. Before, nothing happened.',
  ]),
  WhatsNewEntry('1.162.0', [
    'You press Done once. If the session is busy (or has unsent text in its box, or its computer is away), the message is kept and sent by itself as soon as it can; the same for "Tell it" and for moving a wait to your to-do list. The card never asks you to press again. (It needs server 1.209.0.)',
    'The session list no longer writes the agent\'s name on every row while all sessions use the same agent.',
  ]),
  WhatsNewEntry('1.161.0', [
    'New in Settings: "Answers from Duet". Turn it on, and an answer you give Claude in Duet goes to the session without a second Approve. It is off until you turn it on, and only you can, here in the app. It means you trust Duet to pass your answers on correctly. (It needs server 1.208.0.)',
  ]),
  WhatsNewEntry('1.160.2', [
    'The notification bell, messages to a session, moving a session, the supervisor screens and the Claude login notice now also work when a computer goes by two names (for example acme-xps and XPS).',
  ]),
  WhatsNewEntry('1.160.1', [
    'Answering a card now works when the card and this app call the computer by different names (for example acme-xps and XPS). Before, nothing was sent and the card came back.',
  ]),
  WhatsNewEntry('1.160.0', [
    'The app now also runs on a Mac.',
  ]),
  WhatsNewEntry('1.159.0', [
    'The phone now tells you when an access key that should renew itself has not (the key something outside your computers uses to reach a server), while there is still time to do something about it.',
  ]),
  WhatsNewEntry('1.158.1', [
    'On Windows, a session opened in its own window no longer undoes what another window saved. Before, it could put a server\'s old sign-in back after the app had renewed it, which could end in typing the password again; drafts and settings could be lost the same way.',
    'That window now also takes a renewed sign-in over by itself, within half a minute, so its terminal keeps connecting without closing and reopening it.',
    'Settings are saved in a way that a crash or power cut in the middle of a save can no longer damage.',
  ]),
  WhatsNewEntry('1.158.0', [
    'One Approve now sends a message to a session. If the session is working, or something else keeps it from taking the message, the card says "Approved, waiting to send" and why, and the message goes by itself as soon as it can. Before, the card came back at every press. "Do not send it" takes it back. (It needs server 1.200.0.)',
    'If the session cannot take it for an hour, or its agent has exited, the card comes back once and says so.',
  ]),
  WhatsNewEntry('1.157.0', [
    'The app now renews its own sign-in to each server before it runs out (under 30 days left), so a server you added by hand no longer locks you out after 90 days. A sign-in the server already refuses is replaced through another server you are signed in to, without asking for the password again; only if no other server can vouch for it do you need to sign in again.',
    'When a sign-in has under 14 days left and could not be renewed, Settings > Servers shows how many days are left under that server, and a banner on the session list says so before anything stops working.',
  ]),
  WhatsNewEntry('1.156.0', [
    'A request that waits for your Approve (start a session, send a message, close a session, change Azure DevOps) now pops up over whatever screen you are on: what is asked, the details, how long is left, with the same choices as its card on Now, and Close. It never takes a key from the terminal, and its buttons wake a second after it appears. (It needs server 1.198.0.)',
    'Tapping its phone notification opens the pop-up. An approved close that something stops pops up again and says what is left.',
    'The two old screens behind Now are gone. Now is the one view; with a server too old for it, it says so.',
  ]),
  WhatsNewEntry('1.155.0', [
    'When Claude asks to start a session, its request can now carry full instructions, up to 5,000 characters. The card shows how they begin; tap "Read all of it" to read every word before you approve.',
  ]),
  WhatsNewEntry('1.154.0', [
    'One Approve now closes a session. If it has not confirmed yet that nothing is left open, it is asked at once and closes by itself; the card says "Approved, closing" meanwhile, and "Keep it open" takes it back.',
    'If something is left (an open pull request, unsent text, running work), the card says what it is and you choose: close anyway, or keep it open.',
    'When Claude, from Duet or from another session, asks to start a session, to write to one, to close one or to change an Azure DevOps item, its card now comes first on Now, framed, and says who asks for what: the machine, the project, the whole task and how long it can still be approved. It is no longer shown as a proposal of the supervisor. Approve and Dismiss work as before. (It needs server 1.195.0.)',
    'When Approve or Dismiss is refused, the card keeps saying why. Before, the reason showed for a few seconds and the card just came back.',
    'The phone now also tells you when such a request asks for a new session or an Azure DevOps change; before, that notice was dropped without showing. Tapping it opens the card.',
  ]),
  WhatsNewEntry('1.153.0', [
    'Phone notifications now say what is asked: the session and its machine on top, then the question with its options (the recommended one marked), or what a finished session did. The words are read from your own server; Google still never sees them.',
    'Tapping a notification opens that session at once. A summary of several still opens Now.',
    'Far fewer "waits on you" notifications: only once something has waited 10 minutes, one sound at most every 30 minutes, and a reminder once a day instead of every 2 hours. Approvals and live questions still come at once.',
  ]),
  WhatsNewEntry('1.152.0', [
    'When your Claude logins need you, the phone now says so ("Claude logins need your attention"). Before, that notice was dropped without showing.',
    'Tapping it says to open Claude logins on your PC, and until when a waiting renewal can be approved.',
  ]),
  WhatsNewEntry('1.151.0', [
    'Set how a session notifies you in more places: long-press (or right-click) a card on Now, or the session name at the top of its screen.',
    'A phone notification now has a "Notify level" button. It opens the app on that session\'s level picker and leaves the notification in place.',
  ]),
  WhatsNewEntry('1.150.1', [
    'Typing in the session filter on a phone (Browse > Sessions) no longer blanks the screen: the filter box and the matching sessions stay in view above the keyboard and follow every letter.',
    'The "Answering ... - Undo stops it" message now leaves by itself after 5 seconds on every phone, and its Undo is readable. It used to stay until swiped away when an accessibility service (an automation app, for example) was on.',
    'New session: while you dictate what it should do, the box scrolls along with your words.',
  ]),
  WhatsNewEntry('1.150.0', [
    'Sessions that have cards in Mission Control now show a small count on their row, in Browse > Sessions on a phone and in the list on a wide window. It is amber when something waits on you, grey for asks and to-dos only. Tap it to see and answer that session\'s cards. It shows nothing when the last read of Mission Control is old or failed.',
    'The cards sheet of a session now lifts above the keyboard, so the answer field and Send stay in view while you type.',
  ]),
  WhatsNewEntry('1.149.1', [
    'The cards line under a session header now also shows when you open the session from the Sessions list (the phone\'s Browse > Sessions), from a fork or from the Supervisor, not only from Mission Control.',
  ]),
  WhatsNewEntry('1.149.0', [
    'A session opened from Mission Control now shows its own cards: a line under the header, such as "2 waiting on you, 1 ask", appears when the session has cards there. Tap it to see them as on Now and answer them in place (the answer sheet, the reply box, Done on a to-do). An answered card leaves at once. Nothing shows when the last read of Mission Control is old or failed, or when the session was opened another way (a notification tap, a detached window).',
  ]),
  WhatsNewEntry('1.148.0', [
    'Mission Control: the Refresh button now shows a spinner while it reads and then says \'Up to date\' or why not, and a refresh downloads about a sixth of what it did. Now no longer shows a \'<machine> under 1 min old\' chip for every machine when only the Mission Control server was slow to answer: the warning above says that once, and a chip is shown only for a machine that really did not answer.',
  ]),
  WhatsNewEntry('1.147.0', [
    'The notification bell is now where you look: every Mission Control card that belongs to a session (the questions, decisions and to-dos on Now, and the cards on the sessions page) has a small bell in its top row, and so does each session in the session list. On a desktop a click opens a small menu at the bell, on a phone it opens the same sheet as before. Tapping the bell never opens the card.',
  ]),
  WhatsNewEntry('1.146.1', [
    'The Windows app builds again. Since 1.129.1 every Windows build had failed, so desktops stayed on an old version; they now get the current one.',
  ]),
  WhatsNewEntry('1.146.0', [
    'Notifications per session, from every list: each session in Mission Control (its row, the sessions inside it, a mission page), the session screen header and a card\'s details now has a bell. On a desktop it shows the level (Off, Questions, Finished, Everything) and opens a small menu, with a switch to notify at night too; on a phone tap the bell, or long-press a row, for the same choices. A right-click on a desktop row opens the menu.',
  ]),
  WhatsNewEntry('1.145.0', [
    'Mission Control Now: a close-out the supervisor could not finish, a draft you left unsent in a session (it holds back every prompt the server would type), and a background agent waiting on you are back as ordinary cards on Now, tagged close-out, unsent draft or background agent. Open session takes you to where you answer them.',
  ]),
  WhatsNewEntry('1.144.0', [
    'Mission Control: a Later you set on another device, or before restarting the app, now shows as its "Later: hidden for N hours" row here too, with Bring back (on a server that supports it). A to-do whose session closed ends by itself and sits under Done saying "Ended: its session closed". A to-do you ticked Done whose card comes back says the session still asks, instead of "Back from your to-do".',
  ]),
  WhatsNewEntry('1.143.0', [
    'A notification leaves your phone once it no longer applies, even if you never opened it: "finished" when the session starts working again, "waits on you" once the wait is answered or dropped, "auto-resumed" when that turn ends, and anything from a session that was closed. A newer notification for the same session is never removed by an older one\'s clear.',
  ]),
  WhatsNewEntry('1.142.0', [
    'Notifications: each session now has four levels - Off, Questions (approvals, questions to you, a session that waits on you, API errors, auto-resume), Finished (only when the task is done) and Everything. Auto-resume now reaches the phone too.',
    'Settings has a Quiet hours screen: switch it on or off, set the night start and end, and choose whether Shabbat and Yom Tov count. It is saved on every server. Held notifications arrive as one summary that says how many sessions it covers. Desktop alerts are not held.',
    'A session\'s notification menu has "Ignore quiet hours", so one important session still notifies you at night.',
  ]),
  WhatsNewEntry('1.141.1', [
    'Small card headings, journal and sheet titles are now semi-bold everywhere, as the design file says (some were medium weight). Dialog titles and tab labels are unchanged. A new test keeps the design file and the theme from drifting apart.',
  ]),
  WhatsNewEntry('1.140.0', [
    'Mission Control is now the app\'s only home, with three places: Now, Browse and Machines. Browse holds Sessions - the session list you had as the other home, with its split view on a wide window - and the Board. Settings "Open on" can start the app on Sessions instead of Now.',
    'Missions is no longer a tab: on Now, switch In progress between "Work items" and "Missions". Your cards stay first either way, and a mission opens as its own page with its cards, its sessions and a box to write to the main session.',
  ]),
  WhatsNewEntry('1.139.0', [
    'Mission Control: when you open the app after a while (30 minutes or more), one strip at the top of Now says what changed since you last looked: new questions, newly stuck work, questions cleared, items finished, merges. Dismiss it with the X; it does not come back. It is worked out on this device from what Now already shows, so nothing new is asked of the server. If you close the app without reading it, it is there the next time.',
  ]),
  WhatsNewEntry('1.138.0', [
    'Mission Control: Now says which machine is old or unreachable. A small chip names it ("XPS 3 min old", "Home unreachable - last heard 3 min ago"); with every machine read fresh there is none. It replaces the line that only said a machine did not answer.',
  ]),
  WhatsNewEntry('1.137.0', [
    'Mission Control on the phone: a card shows the question, why it waits and the recommended option as one button, with Later beside it. A tap on the card or on Show all opens it in place. One tap on the button answers (with the usual few seconds to undo it). Show all opens the full context, every option and the reply box. On the phone, the buttons and option rows on these cards are at least 48 dp tall. The desktop card is unchanged.',
  ]),
  WhatsNewEntry('1.136.0', [
    'Mission Control: Start work is on every tab. On the desktop it is the button at the top of the left rail; on the phone it is a round button that steps aside while you scroll down. Machine load is already in its Machine list.',
  ]),
  WhatsNewEntry('1.135.0', [
    'Mission Control: the supervisor\'s recommendations and the cases it asks you about are on Now again, and you answer them there. Approve or Dismiss (with a moment to take it back), edit and send your own words, tell the supervisor, or put it off with Later; a case takes a reply or "Nothing needed". A refusal says why.',
  ]),
  WhatsNewEntry('1.133.0', [
    'Mission Control: a card now says why it comes first. When a session gives a reason ("the release waits") and what waits on it ("blocks #703"), that is the one reason line on the card, in amber when something is held up. Without one, the card shows the server\'s own line as before.',
  ]),
  WhatsNewEntry('1.132.0', [
    'Removed two screens that were no longer used: the Questions page (Mission Control answers on Now) and Ask (the Ask tab on the phone, the Ask panel on the desktop). "Ask about this" on a card still works.',
  ]),
  WhatsNewEntry('1.131.0', [
    'Mission Control: the same state now has the same colour and the same words on every screen. Needs you is amber, Stuck is red, Working is blue, Waiting is grey - on Now, Missions, Sessions and the Board. The Now pill "Waits on you" is "Needs you", a mission that was "Moving" is "Working", and a suspect wait is red everywhere instead of amber on one screen and red on another. Teal now means only "you can act here".',
  ]),
  WhatsNewEntry('1.129.2', [
    'Mission Control opens at once on a fresh start: it shows its last answer, with how old it is, while it reads again, and asks the server that answered last first. A machine that is switched off no longer holds the first screen back.',
  ]),
  WhatsNewEntry('1.129.1', [
    'Dictation through the phone\'s or tablet\'s own microphone no longer stops listening at every pause. The first word after a pause used to lose its beginning, so "weird" could come out as "beard" and "irrelevant" as "relevant".',
    'Push: each phone or tablet now registers under its own name (for example "Samsung SM-X306B") instead of every device being listed as "S25".',
    'Push: the app now registers with your servers on every start. It used to try before its server list had loaded, so it registered with none.',
  ]),
  WhatsNewEntry('1.129.0', [
    'Mission Control: every card folds and comes back the same way, on every screen. A card you answered, put off or moved to your to-do comes back only when there is a reason, and the reason is shown on top of it - "Not taken: ... the session still asks", "Asked again", "Later ended", "Back from your to-do" - never just because some seconds went by.',
    'Done on a card that asks you to merge or land a pull request checks it first. If one is still open, nothing is sent and the card comes back saying "Still open: PR #...". A PR that cannot be read is named, and the session is told all the same.',
    'Mission Control: Done and Send back on a to-do act at the tap - the row moves under Done, or leaves the list, at once - instead of staying until the next read, and a second tap no longer says "no such to-do". A to-do with no title shows its session and what it asked.',
    'Tap the "Later: hidden for N hours" row to see the card and bring it back now.',
  ]),
  WhatsNewEntry('1.128.3', [
    'No change in the app: Mission Control\'s design is now written down in one place, so the coming changes make every screen use the same colours, words and card behaviour.',
  ]),
  WhatsNewEntry('1.128.2', [
    'Missions tab: a question card folds the moment you pick an answer, as the cards on Now do. It shrinks to one line ("Answering: ...") with Take it back right there, then "Sending" and "Answered", instead of staying open with a status line. If the send fails, the card opens again.',
  ]),
  WhatsNewEntry('1.128.1', [
    'A session you start or star now goes to the top of your favorites, not the bottom. Dragging a favorite still puts it exactly where you drop it.',
  ]),
  WhatsNewEntry('1.128.0', [
    'Tapping a notification now opens Mission Control on that session\'s card, outlined for a few seconds - for every kind of notification, whichever home you chose. When the session has no card there (it simply finished, say), or the servers do not answer, the session itself opens.',
    'The Questions page is hidden: Mission Control answers every question in place. The Questions button, the "need you" rows and "Open to the inbox at launch" are gone with it.',
  ]),
  WhatsNewEntry('1.127.2', [
    'Mission Control: a card folds the moment you act on it. Pick Later and it shrinks to one line ("Later: hidden for 2 hours") at once, instead of staying open until the server answers. Pick an option and it shrinks to "Answering: ..." with Take it back right there, then "Answered". If the Later fails, you take the answer back, or the card comes back later, it opens again.',
    'When a tall card folds while you are scrolled down to its options, the list follows it, so its one-line row stays in view instead of the cards below jumping past.',
  ]),
  WhatsNewEntry('1.127.1', [
    'Dictating in the New session sheet stops when you leave the app or lock the screen, as it already did in a session.',
    'Dictation through a headset falls back to the phone\'s microphone, and says so, when the headset fails or your speech service does not accept its sound. With two headsets connected, it listens through the one you hear sound in.',
  ]),
  WhatsNewEntry('1.127.0', [
    'New session: the "What should it do?" box has the same mic as a session\'s message box. Tap it and say what the session should do - no keyboard - then Create. It switches English and Hebrew the same way, and stops when you press Create or close the sheet.',
  ]),
  WhatsNewEntry('1.126.0', [
    'Dictation hears you through your Bluetooth headset: with earbuds or a headset connected, the mic button records from their microphone, so the phone can stay in your pocket. The line above the message box names the microphone in use, for example "Listening · English · AirPods".',
    'While the mic is open the headset switches to its call link, so music in it sounds like a phone call until you stop. With no headset, or if its link does not come up within a few seconds, the phone\'s own microphone is used as before, and the line says so.',
  ]),
  WhatsNewEntry('1.125.1', [
    'Mission Control: a card you answered no longer comes back as "Not taken" when the app simply could not reach the server for a while. It says so only when a fresh read shows the session still asks, so you are not asked to answer twice.',
    'The "show the latest" button appears only when a card is new or answered elsewhere. The work in progress under the cards now updates by itself, so the button no longer shows up when nothing new is waiting for you.',
  ]),
  WhatsNewEntry('1.125.0', [
    'Mission Control opens on a cleaner Now: at the top, every question waiting for you, with its options, their consequences and a reply box already showing - answer without opening anything. Below it, one line per piece of work in progress: what it is doing now, which session runs it, and whether it waits on you, is stuck or is moving.',
    'Finished, waiting-for-test, not-started and closed work is folded into one line at the bottom; Show opens it. Search is behind the magnifier in the header, and a row\'s menu opens its session or mission, sends a message or starts a new session there.',
  ]),
  WhatsNewEntry('1.124.1', [
    'Mission Control: a card you are about to answer no longer goes stale when its session reports again - the answer is taken, and the card follows the session\'s newer words. A card that is no longer asked is dimmed and says so, and one that could not be read says which server did not answer.',
  ]),
  WhatsNewEntry('1.124.0', [
    'New session: a description too long for the start line is now sent for you. The session starts, and as soon as Claude is ready your text goes in as its first prompt, on one line - no need to press Send. A server not yet updated, or a text over 8000 characters, still leaves it in the message box for you.',
  ]),
  WhatsNewEntry('1.123.0', [
    'The app now opens on Mission Control: your projects, missions and items, with the cards that wait for you in place.',
    'Prefer the session list? Settings > "Home on launch" > Sessions. If you had already chosen there, your choice is kept.',
    '"Open to the inbox at launch" works only with the Sessions home. A notification still opens what it is about.',
  ]),
  WhatsNewEntry('1.122.1', [
    'A prompt or reply in Hebrew now reads right to left in the chat, aligned right, even when it is full of English words, paths and code. The box you type in follows the same way. English text, and an English reply that only quotes a Hebrew name, stay left to right.',
  ]),
  WhatsNewEntry('1.122.0', [
    'Mission Control holds still while you answer: a card you answered keeps its "Answered" line, a card answered elsewhere is dimmed, and new cards wait behind a floating "new" button. Nothing moves until you press it, Refresh, or pull down.',
    'Start work has a third choice, Describe: say what it should do, with no work item. The session finds the matching item in the project\'s tracker, or opens one, then does it.',
    'A task too long for the start line no longer gets refused: the session starts, and your text waits in its message box for you to send.',
  ]),
  WhatsNewEntry('1.121.0', [
    'The app now tells your server which screen you are on and how long you stay there, which notification you opened, and from which screen you answered a session. Only screen names, the kind of device and the app version are sent, never what you type, so you can see later which screens you actually use.',
  ]),
  WhatsNewEntry('1.120.0', [
    'Mission Control has a new Missions tab: the home of your sessions, grouped by mission. It says how many things wait for you, shows each one with where it came from (mission, child, grandchild) and the item it is about, and lets you answer on the spot.',
    'Under that, each mission shows what it is doing, who asks you, its open work by stage, and how much is finished. Tap one to see its page, its sessions by generation, and a box to write to its main session.',
    'A session can be moved into a mission (or back to its own) from its menu, and a tracker item can be attached to a mission, or the one the session reported with a tap.',
    'New session: describe what it should do and the app starts Claude with that text; pick "Part of" a mission to start it inside one. The tab shows only when the server supports it.',
  ]),
  WhatsNewEntry('1.119.0', [
    'A session you start (New session, Fork, Resume) is now pinned to your favorites.',
    'Settings > "Pin sessions I start" turns that off. Sessions an agent starts are never pinned.',
  ]),
  WhatsNewEntry('1.118.0', [
    "A mission has a + (on its home card and on its page): it opens Start work with the mission's project and items, and the new session joins that mission under its lead, with no trip to the sessions list.",
  ]),
  WhatsNewEntry('1.117.1', [
    "Take over as lead and Hand to a lead on an effort's page now keep you on that work: the page moves to the effort the session joined, instead of saying it is not running any more.",
  ]),
  WhatsNewEntry('1.117.0', [
    "An effort's page puts its problem first: tap the line to see why it is flagged, and each fix the server offers is a button (Take over as lead, Hand to a lead).",
    'A running effort comes before its history: live sessions first, closed ones fold under Closed (N). When the lead has closed, the page says how long ago and on which machine.',
    'Item chips on an effort open the item, +N opens the whole list, and a stuck effort shows its top fix as one button right on its card.',
  ]),
  WhatsNewEntry('1.116.0', [
    "What's new: after an update the app opens this page once, so you can see what changed.",
    'Mission Control home: one page, project > mission > item, each waiting card shown once, in place.',
    'A "Waiting on you" bar at the top steps through the cards that need you; search filters the list.',
    'Live sessions have Open and Message right on their row; closed and not-running sessions fold away.',
  ]),
];

/// The entries to show for a build at [current] ('1.116.0') that last showed the
/// notes for [lastSeen] (null = never): every entry newer than [lastSeen], or just
/// the newest on a first run. Empty = show nothing (already seen, or no entry).
List<WhatsNewEntry> whatsNewToShow(String? lastSeen, String current,
    {List<WhatsNewEntry> entries = kWhatsNew}) {
  if (lastSeen == current) return const [];
  final upTo = entries.where((e) => _cmp(e.version, current) <= 0).toList();
  if (lastSeen == null) return upTo.take(1).toList();
  return upTo.where((e) => _cmp(e.version, lastSeen) > 0).toList();
}

int _cmp(String a, String b) {
  List<int> p(String v) =>
      v.split('.').map((s) => int.tryParse(s) ?? 0).toList();
  final x = p(a), y = p(b);
  for (var i = 0; i < 3; i++) {
    final d = (i < x.length ? x[i] : 0) - (i < y.length ? y[i] : 0);
    if (d != 0) return d;
  }
  return 0;
}
