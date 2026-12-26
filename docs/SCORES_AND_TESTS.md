# What a 5 means, and how a stranger can check it

The scores are those of the [audit of 23 December](AUDIT_2026-12-23.md). **None is raised here**: work was done on several of
them since, but the same hand did the work and the scoring. A score goes to 5 when somebody outside has done the check in
the last column and written down what happened.

| Segment | Now | It is a 5 when | Who checks, how long |
|---|---|---|---|
| Product | 3 | A planner does a whole week (late, make, buy, promise, book receipts) on six pages or fewer, without asking for a page | Planner, 20 min (test A, tasks 1 to 5) |
| First use | 4 | Four of five planners who never saw it get a plan from their own files and can say why one number is what it is, in 30 min | Five planners, 30 min each (test B) |
| UX flows | 4 | In test A nobody is stuck longer than a minute, and nobody lands on a page without knowing the way back | Two planners, 10 min (test A) |
| UI | 4 | A designer who has not worked on it finds no serious fault on Home, Buying, the board, the map and the phone | Designer, 45 min (test C) |
| Accessibility | 4 | Someone who uses a screen reader every day finishes tasks 1 to 4 of test A alone | Screen reader user, 45 min (test D) |
| Planning numbers | 4 | One real month: every difference between the plan and what the planner ordered is explained, and none is a mistake of the plan | Planner with last month's files, 55 min (test E) |
| Architecture | 3 | Left out on purpose: the database and scaling wait for the owner's word | – |
| Security and privacy | 4 | An outside tester finds no way to read or change another company's data | Penetration tester; days, not an hour |
| Data integrity | 4 | Two people edit the same company for 15 min on two computers, one of them losing the network, and every edit is there or was refused out loud; the same against the real Google copy | Two people, 30 min (test F) |
| Speed and scale | 4 | The planner's own company saves and plans without a wait worth mentioning; a 1,000-place company never holds others up for more than 0.1 s | Developer, `npm test` (speed group), 10 min |
| Reliability and operations | 3 | The server is stopped in the middle of the work; within 5 min someone is told, and nothing is lost | Whoever runs it, 30 min; needs decision 4 |
| Code quality and tests | 4 | A developer new to it changes one planning rule, with its hand-worked case, in an hour, by reading the README and CLAUDE.md alone | Developer, 60 min |
| Trust and growth | 3 | Name, terms, licence, price and contact are on the first page | Owner; decisions 1 and 2 |
| Excel and ERP exchange | 3 | A week's orders go to Tally or Excel, are changed there and come back, with nothing typed twice | Accountant with Tally, 45 min |
| Indian formats and tax | 4 | The GST portal's own checker and Tally accept the files | Accountant with a sandbox login, 45 min |
| Weekly routine | 4 | A planner uses it four Mondays in a row without being reminded by us | One planner, four weeks |

## What changed since, for whoever scores next

- **Product, weekly routine**: Home links straight from "Make" and "Buy" to where it is done, so the week needs five pages: Home,
  Firm orders, Buying, Customer orders, Stock and actuals. It was six, with the week's list in between.
- **First use**: one week's work on the pump maker's example, taught by doing it. A step ticks only when the app's own state says it was done.
- **UX flows**: the Material and Master data pages are still dense. Machine load and the map were cut to what is read.
- **UI**: rarely used tabs moved under "More", and colour is kept for what is wrong. No designer has looked at it.
- **Accessibility**: the week can be worked with the keyboard alone (`?` lists the keys; they can be switched off). Still no screen reader test.

## Test A: ten minutes, two planners who have never seen it

**You need** a computer, the app's address, and one person to watch and write. Two planners, one after the other, who do not
talk to each other about it. The watcher says nothing except the sentences below.

Read aloud: *"This is a planning tool. We are testing it, not you. Say what you are thinking. If you would give up, say so."*

| | Time | Say | It worked when |
|---|---|---|---|
| 0 | 5 s | Show the first page for five seconds, then hide it: *"What is it? Who is it for? What would you press?"* | They say planning or orders, a maker or seller of goods, and the example or "bring my files" |
| 1 | 1 min | *"Open the example. What must this company buy this week?"* | They read out the four purchases: mechanical seals, 10 HP motors, casings, impellers |
| 2 | 2 min | *"Which customer gets the most units late, and why?"* | Gulf distributor, 103 units; the assembly line has too few hours, or the parts and goods cannot get there sooner |
| 3 | 2 min | *"Do something about it, and tell me what it changed."* | With the line's overtime: 182 late units become 123. Any other change counts if they can say what it did |
| 4 | 2 min | *"Why does it say to buy 1,500 seals, not fewer?"* | They open the reason for the quantity and repeat it in their own words |
| 5 | 2 min | *"A customer wants 10 farm pumps. When can you promise them?"* | They read out a date from the new-order form |

Write for each task: done alone / done after a pause of more than a minute / not done, and the words they used where they
stopped. Then ask: *"What do you use today, and what would stop you using this on Monday?"*

**Read it like this**: a task that either planner did not do is a fault of the app. Two planners show the biggest faults, not a percentage.

## The other tests, each under an hour

**B. Own files (30 min).** A planner brings one export of stock, one of sales and one of open orders. *"Get from these to a buy list you
believe."* Write down every question they ask, and each column the import got wrong.

**C. Designer (45 min).** Open Home, Buying, the board and the map, in both looks, on a computer and a real phone. For each: what is the page
for, what is the one next step, what would you remove? List faults as serious (someone acts wrongly), annoying, or taste.

**D. Screen reader (45 min).** Tasks 1 to 4 of test A with NVDA, JAWS or VoiceOver, screen covered. Write where the reader said nothing,
said too much, or left them somewhere unexpected.

**E. Real month (55 min).** Load the files as they were on the first of last month. Compare the buy list with what was ordered: same,
different and the plan was right, different and the planner was right. Only the last kind is a fault; take each one's "why" page along.

**F. Two at once (30 min).** Two people in one company change prices, stock and orders at the same time; one switches the network off for two
minutes and goes on working. Compare the list of what each did with the History page.

## Ideas that would lift this most over what planners use today

Not built. Cost: S is days, M a week or two, L more. "What they use today" is mostly Excel, and Tally beside it.

| Idea | What the planner gains | Cost | What to try first |
|---|---|---|---|
| **The Monday message**: late, make, buy, on the phone, before the day starts | The answer without opening anything. No spreadsheet does this | M, and an e-mail or WhatsApp sender (decision 4) | Send it by hand to three planners for three Mondays; does anyone open it? |
| **Buy list as an Excel file that comes back** | Keep the habit of changing numbers in Excel; the app shows what was changed and what it costs | M | Give one planner the file as it is now and watch what they do to it |
| **Supplier answers by link** become dates in the plan by themselves, with "this makes 40 pumps late" | An hour of phone calls a week | S to M: the supplier link exists | One supplier, one month |
| **"What would it take?"** on a late order: overtime, a quicker ship, or part of the order, each with cost and new date | The decision, not only the bad news. Costly planning tools do this and spreadsheets cannot | M: fixes are already worked out on the Performance page | Test A, task 3: do people look for it on the order? |
| **Tally connection** instead of files | Stock and open orders are right without typing | L | Ask five planners how old their stock figure is on Monday |
| **Say it, then confirm it**: "Hosur is a week late" becomes a proposed change with its effect | Changes entered when they are heard | M, and running costs | Collect 50 sentences planners say; how many are clear? |
| **How good were last month's plans?** promised against delivered, per product | Reason to trust, or not, each number | S to M | Test E gives the first one by hand |

If only one: "What would it take?". It is the question every planner asks right after "why is it late", and most of the work exists.

## Decisions only the owner can make

1. **The name and the web address.** The name holds "SAP" and echoes Kinaxis: ask a lawyer first. The logo works with any name; search results and the shared picture can only be tried at the final address.
2. **Terms, licence, price and contact.** Nobody can buy it without them.
3. **Six pages or thirty.** "Show fewer pages" exists; should a new company start that way for everyone?
4. **Who sends messages** (e-mail or WhatsApp), and who is woken when the server stops.
5. **Database and scaling**: left alone as asked.
6. **Who runs tests A to F**, and by when. Test A first: ten minutes each, and it can change what is worth building.
