# Three choices to make before I build

Look B, the landing page with sign-in, and the logo. Nothing in the app has changed. The pictures are on a private page; this file holds the words (26 December 2026). Every figure in the pictures comes from the app's own plan for Coromandel Pumps, the invented example company.

Suggested:

- Look B: **Timetable.** One picture shows where goods are, when they arrive and what is late, on Home and on the board. I'd borrow the weekly “over the brim” chart from Water for machine hours.
- Landing and sign-in: **Order sheet.** It shows the actual product: this week's orders, and which ones change when the ship is late.
- Logo: **Slope.** It stays clear at 16 pixels, and it is the same line the Timetable look draws for every order.

## Look B: Home and the planning board

### Timetable

Borrowed from railway timetables. Time runs across, places run down, and each order is a line from where it leaves to where it arrives. A flatter line is a slower trip. Red arrives late.

- **Good at:** showing cause. You can follow a late motor to a late run to a late customer without changing page.
- **Weak at:** companies with hundreds of places. It needs grouping and a “late only” filter from the start.

### Water

The plan as a river, as wide as the pumps due each week. Red is the part that arrives late. Runs are filled vessels, and machine hours overflow a brim when too much is asked.

- **Good at:** calm, and seeing trouble early in the season.
- **Weak at:** precision. Rounded ends blur when a run starts and stops, and it shows when things are late, not why.

### Blocks

The company as a model on a table. On Home, height is stock on hand or pumps late. On the board, taller is more pumps and longer is more time.

- **Good at:** being remembered, and explaining the network to someone new.
- **Weak at:** daily work. Tall blocks hide what stands behind them, and amounts are harder to compare. It also needs a light version.

## Landing page and sign-in

All three keep your headline and have one main button. The app calculated twelve cases: 0 to 10 days late, with and without an extra shift.

### Ship

The best-looking of the three, but a newcomer has to work out what the dots are.

### Order sheet

The quietest of the three. Its strength is that it answers “what do I buy and make?” before you press anything.

### Containers

The loudest and easiest to remember. It shows the problem, but not what to do about it.

## Logo

- **Slope:** goods moving from one place to another over time. The simplest shape and the clearest when small.
- **Join:** many parts become one product. It needs more room; the gap closes at 16 pixels.
- **Fit:** what you have, filling what you need. Solid on an app icon, but it says nothing about time.

None of them uses a letter, so they survive a new name. I haven't checked any of them against registered trade marks.

## What I found in the app today

I walked it signed out with empty storage, on desktop and phone. No page gave an error or scrolled sideways.

### The owner: “what do I buy and make today?”

- Home says 17 orders start this week but doesn't name one product to buy or make.
- “Review this week's orders” opens all 243 orders, not the 17, with the dates cut off at the right.
- The title of Home is a date range, not an answer.
- The three late amounts on Home (103, 46 and 34) add up to 183 beside a total of 182, because each is rounded on its own.

### The first-timer

- The landing page has two buttons of nearly equal weight, then 12 industry cards and repeated links.
- On a phone, the real figures start below the first screen.
- The Supply plan page has 1,086 words, 85 buttons, 73 badges and two rows of tabs.
- Names such as “S&OP cycle”, “MO-0007-01” and “#7-01” are not explained where they appear.
- Performance shows 20 measures; 18 say “No data”.
- Customer orders, Stock and actuals, and Set up have the same menu icon.

### The expert

- Seven figures and two toolbars come before the board, which shows two machines.
- Every page repeats Recalculate, Plan everything, a calculated time and “How this is calculated”.
- Buying has nine tabs.
- After signing in from Buying, you stay on Account and must find your way back.

## Where a button takes you away mid-task

None of these offers a way back. Pressing the browser's Back button returns you, but six forms came back empty with no warning: new customer order, new order check, product edits, scenario names, the Buying filter and the account form. I will fix each in the part that touches it.

| Page | Takes you to | Half-filled work lost? |
|---|---|---|
| Home | Set up, Places, Data check and others | No |
| Customer orders | Customers, Payment terms, Customer prices, Set up, New order check | Yes, the new order form |
| Order promising | New customer order, Confirmations, Allocations, Stock and actuals | Yes, the new order check |
| Buying | Suppliers, Purchasing sources, Set up, Planned orders | Yes, filters |
| Buying, invoices to pay | Suppliers, Contracts | Not tested |
| Set up | Places, Lanes, Products, Customer prices, Purchasing and Production sources, Materials, Demand, Bring in files | Yes, product edits |
| What-if | Versions | Yes, scenario names |
| Demand forecast | Supply plan, Promise dates, Demand data | Not tested |
| Capacity plan and Machine load | Machines and shifts, Planned orders, Products at places, Machine data | Not tested |
| Materials | Planning board, Products at places, Stock policy, data tables | Not tested |
| Map | Set up, Supply plan for a place, Places | Not tested |
| Shop-floor schedule | Data check, Supply plan | Not tested |
| Stock and actuals | Firm orders, Promise dates, Set up | No, the count is kept |
| Transport | Lanes, Carriers, Deliver, Invoices owed | Not tested |
| Warehouse | Scan, Bins, Deliver | Not tested |
| Job work and drop-ship | Billing, Invoices, data tables, Set up | No, kept |
| S&OP and its cycle | Products at places, Lanes, Budgets, Versions, Data check | Not tested |
| Money | Set up, Accounts, What-if | Not tested |
| Bills, Product variants, Quality, Performance | Set up, Customer orders, data tables, Stock and actuals, Data check | Not tested |
| The save status in the top bar | Account, from any page | Yes, whatever form is open |
| Sign in | Leaves you on Account, not where you were | Yes, the account form |

## Clicks today

Counted from the landing page. The wait is the app's own response time on my machine, not how long a person needs. This is the “before” for every later part.

| Task | Clicks | App wait |
|---|---|---|
| Create this week's 4 purchase orders | 3 | 178 ms |
| See what to buy and make this week | 2, but it lists all 243 | 134 ms |
| See who is late and why | 2 | 129 ms |
| Reach the planning board | 3 | 155 ms |
| Go from sample files to a plan | 3 | 165 ms |
| Open the form for a new order date | 2 | 123 ms |
| Make an account while on Buying | 7 actions, then left on Account | 192 ms |

## Your ten points

I'd use all ten. Six as written, four with a limit:
- **Delete extra text:** I'd keep the short “why this number” lines. They are what the app is for.
- **Badges only for exceptions:** yes, but late orders on the board keep a word as well as a colour, for people who can't see red.
- **Full row clickable:** in lists you read, not in tables you type in, where a stray click would open something.
- **Loading skeleton:** only after about 0.3 seconds. Most plans here take less, and a flash of grey would look slower.

## What I couldn't check

- No real person has seen these. The five-second test and any human timing need someone other than me.
- I didn't use a screen reader, or a real phone; phone pictures are an emulated 390-pixel screen.
- The sketches use one small company. I haven't drawn one with hundreds of places or machines.
- Jumps marked “Not tested” come from reading the code; I didn't half-fill a form on those pages.
