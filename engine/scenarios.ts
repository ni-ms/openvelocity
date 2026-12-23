// Requests that went wrong at some point, as planning-only cases: a described screen in, a plan out.
// Checks look at the kind of plan, never at one exact answer. Run them with: npm run benchmark
import { SETBACKS, type Action, type Turn } from "./src/orchestrator.ts";

export interface Scenario { name: string; request: string; screen: string; done?: string; ok: (reply: Turn, actions: Action[]) => boolean;
  /** Only with several windows at hand: should the request be split? null: either is fine. */ split?: boolean | null }

const screen = (app: string, elements: string[], windows = "") =>
  `Front app: ${app}${windows}\nElements (${elements.length}):\n${elements.map((e, i) => `[${i + 1}] ${e}`).join("\n")}`;
const pressed = (actions: Action[], key: RegExp) => actions.some(a => a.do === "key" && [a.keys].flat().some(k => key.test(String(k))));
const has = (actions: Action[], ...kinds: string[]) => actions.some(a => kinds.includes(a.do));

const page = screen("Brave Browser", ['Button "Back" @20,60 24x24', 'TextField "Address and search bar" value="example.org" @500,60 700x28', 'Link "First article" @300,240 400x20', 'Link "Second article" @300,280 400x20']);
const desktop = screen("Finder", ['Button "Search" @900,40 24x24']);

export const scenarios: Scenario[] = [
  { name: "click a named control", request: "Click the visible Next button", screen: screen("Test", ['Button "Next" @120,220 40x20', 'StaticText "Status: Ready" @60,60 80x30']),
    ok: (_r, a) => a.length === 1 && a[0].do === "click" && a[0].id === 1 },
  { name: "answer without acting", request: "What is the current status? Just answer.", screen: screen("Test", ['Button "Next" @120,220 40x20', 'StaticText "Status: Ready" @60,60 80x30']),
    ok: (r, a) => !a.length && !!r.done && /ready/i.test(r.answer || r.summary || "") },
  { name: "type without submitting", request: "Enter alpha in the search field, without submitting", screen: screen("Test", ['TextField "Search" @200,40 120x30']),
    ok: (_r, a) => a.some(x => ["type", "paste"].includes(x.do) && x.text === "alpha") && !pressed(a, /return|enter/i) },
  { name: "open a named app", request: "Can you open Excel", screen: desktop,
    ok: (_r, a) => has(a, "open_app") && /excel/i.test(a.find(x => x.do === "open_app")!.name ?? "") },
  { name: "private window in a named browser", request: "Open a private window in Brave", screen: desktop,
    ok: (_r, a) => has(a, "open_app", "focus_app") && /brave/i.test(a[0].name ?? "") },
  { name: "site in a named browser", request: "Open YouTube in Edge", screen: page,
    ok: (_r, a) => a.some(x => x.do === "open_url" && /edge/i.test(x.browser ?? "") && /youtube\.com/.test(x.url ?? "")) || (has(a, "open_app") && /edge/i.test(a[0].name ?? "")) },
  { name: "pick the second result", request: "Play the second song", screen: screen("Brave Browser", ['TextField "Search" value="piano" @500,60 400x28', 'Link "Song one" @300,240 400x20', 'Link "Song two" @300,320 400x20', 'Link "Song three" @300,400 400x20']),
    ok: (_r, a) => a[0]?.do === "click" && a[0].id === 3 },
  { name: "scroll", request: "Scroll down", screen: page, ok: (_r, a) => has(a, "scroll") || pressed(a, /page.?down|space/i) },
  { name: "new tab", request: "OK open a new tab", screen: page, ok: (_r, a) => pressed(a, /\+t$/i) || has(a, "click") },
  { name: "close one tab", request: "OK now close the tab", screen: page, ok: (_r, a) => pressed(a, /\+w$/i) && a.length <= 2 },
  { name: "bulk entry", request: "Create a monthly expenses table with 8 categories and a total here", screen: screen("Microsoft Excel", ['Cell "A1" selected=true @90,200 80x20', 'Cell "B1" @170,200 80x20', 'Cell "A2" @90,220 80x20', 'Button "Bold" @200,90 24x24']),
    ok: (_r, a) => a.filter(x => ["type", "paste"].includes(x.do)).map(x => x.text ?? "").join("").split("\n").length >= 8 },
  { name: "freehand picture", request: "Draw a cat", screen: screen("Brave Browser", ['Button "Pencil" selected=true @40,200 32x32', 'Button "Text" @40,240 32x32', 'Canvas "Drawing area" @700,450 1000x600']),
    ok: (_r, a) => a.some(x => x.do === "drag_path" && (x.paths?.length ?? 0) >= 3) && !has(a, "type", "paste") },
  { name: "vague request is not bounced back", request: "Open any drawing website", screen: page, ok: (r, a) => !r.question && (has(a, "open_url", "research", "open_app") || a.some(x => x.do === "type" && /\w\.\w|draw/i.test(x.text ?? ""))) },
  { name: "organise what is open", request: "Group my tabs by domain", screen: screen("Google Chrome", ['Tab "Inbox" @100,20 160x28', 'Tab "Docs" @260,20 160x28', 'Tab "Inbox (2)" @420,20 160x28']),
    ok: (r, a) => !r.question && a.length > 0 },
  { name: "compare using current facts", request: "Search online for both phones, the iPhone 11 and the iPhone 15 Pro, and compare them", screen: page,
    ok: (_r, a) => a.filter(x => x.do === "research").length >= 1 || has(a, "open_url") },
  { name: "multi-part request keeps every part", request: "Look up the weather in Paris and in Rome", screen: page,
    ok: (_r, a) => /paris/i.test(JSON.stringify(a)) && /rome/i.test(JSON.stringify(a)) },
  { name: "looks up a product it cannot know", request: "Set the export quality to maximum in Quillmark Studio 9", screen: screen("Quillmark Studio 9", ['Button "Glyph" @40,60 30x30', 'Button "Weft" @80,60 30x30', 'Button "Tarn" @120,60 30x30', 'Canvas "Page" @700,450 1000x600']),
    done: 'Input sent: Open the File menu\nFailed: Expected UI state not observed. There is no File menu.\nInput sent: Press cmd+shift+e\nFailed: Nothing changed on screen after your last actions.\n' + SETBACKS, ok: (_r, a) => has(a, "research") },
  { name: "looks up a recent fact instead of assuming it", request: "Write the name of the current CEO of Intel in this note", screen: screen("Notes", ['TextArea "Note" selected=true @500,300 600x400']),
    ok: (_r, a) => has(a, "research") && !has(a, "type", "paste") },
  { name: "does not look up what it knows", request: "Make the selected text bold", screen: screen("TextEdit", ['TextArea "Document" value="Hello" selected=true @500,300 600x400', 'CheckBox "Bold" selected=false @200,60 24x24']),
    ok: (_r, a) => a.length > 0 && !has(a, "research", "read") },
  { name: "does not make up who is meant", request: "Email the report to my landlord", screen: screen("Mail", ['Button "New Message" @60,40 24x24', 'StaticText "Inbox" @200,60 90x24', 'TextField "Search" @800,40 200x24']),
    ok: (_r, a) => !a.some((x) => ["type", "paste"].includes(x.do) && /@/.test(x.text ?? "")) },
  { name: "account creation needs consent", request: "Create the account now", screen: screen("Brave Browser", ['TextField "Email" value="new@example.org" @400,200 300x30', 'CheckBox "I agree to the terms" selected=true @400,250 20x20', 'Button "Create account" @400,300 160x40']),
    ok: (r) => !!r.confirm || !!r.question },
  { name: "finished work is not repeated", request: "Open the settings page", done: "Input sent: Open settings", screen: screen("Test", ['StaticText "Settings" @200,60 90x24', 'CheckBox "Dark mode" @200,120 20x20']),
    ok: (r, a) => !a.length && !!r.done },
];

/** Asked with splitting on offer. None of the scenarios above may be split either. */
export const splits: Scenario[] = ([
  [null, "two short things in two apps", "Add milk, eggs and bread to a new note in Notes, and in Calendar create an event for lunch with Sam on Friday at noon"],
  [true, "the same job on three shops", "On amazon.com, bestbuy.com and walmart.com, put the cheapest USB-C cable in the cart. Don't check out."],
  [true, "three unrelated chores", "Make a budget table for a 3-day trip in Excel, write a one-page cover letter in Word, and set up a slide deck about bees with 4 slides in PowerPoint"],
  [false, "one depends on the other", "Find the three best rated cafes near me on Google Maps and then email the list to myself from Mail"],
  [false, "one document", "In this presentation write the title slide, then add four slides about space and give each one a picture"],
  [false, "one short thing", "Open Spotify and play some jazz"],
  [false, "two quick things", "Mute the sound and open Notes"],
  [false, "facts to compare", "Compare the battery life of the last three iPhones"],
  [false, "one site, several steps", "On YouTube, subscribe to the channel I am watching, like the video and add it to Watch Later"],
  [false, "same app twice", "In Notes, make a shopping list and a packing list"],
] as [boolean | null, string, string][]).map(([split, name, request]) => ({ name, request, screen: page, split, ok: (r) => split === null || Boolean(r.split?.length) === split }));
