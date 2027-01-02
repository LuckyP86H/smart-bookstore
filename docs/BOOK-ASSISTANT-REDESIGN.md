# Book assistant: redesign recommendation

2027-01-02. Status: the Ask page is proposed, not built. Two parts of it already run in the current chat assistant (`worker/src/assistant/`): the daily limit, and Jev as an optional judge of which books fit.

## Recommendation

Replace the chat panel with **Ask**: one search box that takes a plain sentence and answers on a normal results page. It also works from a book page, where "this book" means the book you have open.

The AI gets three narrow jobs: understand the request, choose among books the store really found, and word the reason. Ordinary code does the looking up, the price limits and the facts, and only a person's click changes anything.

This is a fixed workflow, not an agent. An agent that chooses its own steps would cost more and fail more often on the models this app can afford, and none of the jobs below needs one.

## What people need, and what the data supports

Live today: 9 listings, which are 5 distinct books. 8 of the 9 are demo data. No listing has a description, and there are almost no reviews or sales. Behind them sit 4,993 reference books with search vectors, which the assistant never looks at.

| Need | Possible today? | Who does the work |
|---|---|---|
| "Something under $15 about British law" | Yes | AI reads the request, code applies the limit, AI picks |
| "Is there a cheaper copy? Which is older?" | Yes, from the book page's data | AI reads the request, code compares |
| "Why are these the same book?" | Yes, from stored evidence and people's answers. No shopper can see this today | Code. This is the one thing other bookstores can't answer |
| "A man wakes up as a bug, what was it called?" | For well-known books | AI guesses, code checks the guess against the reference books |
| "We know that book, but nobody is selling it" | Yes | Code |
| Personal recommendations, review summaries, sales insight | **No**, the data isn't there | Leave out |

Price, genre and author filters stay as they are. For plain browsing of a small shop they beat any assistant.

## Evidence

**Tested on the live models and data, 2027-01-02.** Small samples, so read them as direction rather than proof.

| Question | Result | So |
|---|---|---|
| Can the current small model turn a message into a typed request? | Right job and price limit in 12 of 12, in English and Chinese. It muddled another detail in 3: twice it took a Chinese message to mean Chinese books | The first step is feasible. Language needs its own test cases |
| Can search vectors find a half-remembered book? | 1 of 7 in the top 20 (an approximate test, using compressed vectors) | Don't rely on them for this |
| Can the model name it instead? | 11 of 12 famous books, 3 of 10 lesser-known ones, with some invented titles | Useful, but show a guess only after finding it in the reference books |
| Does the current pick step behave? | 24 of 24, including "nothing fits" and an attempt to override its rules | Keep it |

**Jev for choosing (added the same day, built).** Two tests, each over a pretend shop of 20 books:

| Test | Model alone | Jev chooses, model writes |
|---|---|---|
| 32 questions, used to choose Jev's 0.5 cut-off | 30 and 30 | 32 and 32 |
| 48 new questions, cut-off and wording fixed beforehand | 45 | 46 |

The second test is the fair one, and it is a tie. Jev's clear gains are half the Workers AI cost, and books that still fit the question when the writing model is down. Both missed the parliamentary bulletin for "what did parliament do in 1996", and with Jev's "no" the writing model cannot bring a book back. Jev is now the "choose" step of the live assistant, optional and with the model alone as its fallback. It is also the best lead for half-remembered books: TypeSafe's own example finds the right film among 5,000 in 78 of 100 requests, though with plot summaries, which our reference books lack.

**Published work**

- A pre-registered experiment compared filters, AI chat, and both together. [Chat alone did worst](https://arxiv.org/abs/2610.28639), mostly for open-ended browsing: people asked for things that weren't in the catalogue and settled for early suggestions. Both together did no better than filters. This argues for a page with filters on it, and against expecting a big lift.
- A nine-person study found shoppers [overlook site chatbots](https://www.nngroup.com/articles/site-ai-chatbot/) and can't tell what they are for.
- On real half-remembered-book requests, [models often suggested titles that could not be matched to a real book](https://doi.org/10.1145/3698204.3716466) (2025, older models). Our own test agrees.
- Small open models are fine at one tool call and poor at a chain of them: [81% against 31% for Qwen3-8B, 70% against 7% for Llama 3.1 8B](https://arxiv.org/pdf/2605.07731). Our model was not in that test.
- [Rewriting a search with AI can hurt as well as help](https://arxiv.org/abs/2603.13301), so the shopper's own words are always searched too.
- Vendor guidance says the same: [start with the simplest thing that works](https://www.anthropic.com/engineering/building-effective-agents).

## Alternatives

| Option | For | Against | Verdict |
|---|---|---|---|
| Keep the chat, polish it | Cheapest | Keeps the weakest format, and can't compare copies, explain groupings or enforce a limit | No |
| Better search, no AI | Fast, free, predictable | Can't handle "a cheaper one" or a half-remembered plot | It becomes the fallback |
| **Ask: fixed workflow on a page** | Each step can be tested, it runs on the free plan, and the facts come from the database | A misread request hides good books, so the reading is shown and can be edited | **Yes** |
| Agent that picks its own tools, capped | Handles many-part requests | About 8 times the AI cost by estimate, and weak on small models | Not yet |
| Agent with saved memory (Agents SDK, Durable Objects) | Saved conversations | Needs a new sign-in scheme, and solves a problem nobody has here | No |
| Buying or grouping on the user's behalf | Novel | Text written by merchants could steer it, and grouping must stay a human decision | No |

The researchers disagreed in one place. One favoured a page-aware panel, another a search box with a results page. I took the page for its format and the awareness of the open book from the panel.

## How it would work

```mermaid
flowchart LR
  A[Message + open book + last results] --> B[Understand<br/>AI, typed request]
  B --> C{Job}
  C -->|find| D[Search + limits in SQL] --> E[Choose and explain<br/>AI]
  C -->|compare copies| F[Read the offers]
  C -->|why the same| G[Read evidence and answers]
  C -->|half-remembered| H[Guesses checked<br/>against reference books]
  E & F & G & H --> R[Results page]
```

- **Page:** the request shown as editable chips ("British law", "under $15"), book cards with a one-line reason, filters beside them. A follow-up refines the same page. It is a headed list, which suits screen readers better than a chat log.
- **Worker:** the existing route grows one file per job. It stays stateless, and the browser sends the open book and the last results.
- **Contracts:** no change to `proto/bookstore.proto`, no migration, same sign-in. Explaining a grouping to shoppers needs a read that leaves out who answered.
- **Cost:** about 3 neurons to understand and 5 to choose. At up to 8 a question, the free 10,000 a day covers roughly 1,250; the daily limit stops at 800, which leaves room for listing vectors. With Jev choosing, the second step takes about half the neurons and adds about $0.0002 a question. Compare and explain need only the first step.
- **When the AI is down:** word search still runs and says so, and the book page's compare and explain buttons need no AI.
- **Honesty:** demo labels, "nothing fits" and "not sold here" stay visible.

## Order of work

1. **Test set.** About 40 questions in English and Chinese with known answers, a third of them with no good answer. The spending limit that was part of this step is built: 800 questions a day for everyone, 10 a minute per address.
2. **Ask page with find.** Replaces the chat panel once it matches it on the test set.
3. **Compare copies and "why the same book".** Buttons on the book page as well.
4. **Half-remembered books,** checked against the reference books.
5. **Then decide** whether merchants want drafted genres and descriptions in the listing form.

## When to move to an agent

Only if all three hold: at least 1 in 10 of 200 real requests fail because they needed a second search that depended on the first; a capped, read-only loop beats this design by 10 points on the test set in three repeat runs; and "nothing fits" answers get no worse. These thresholds are my proposal. Writing each job as a plain typed function keeps that door open.

## Risks and open questions

- **Stock is the real limit.** With 5 books, most honest answers are "nothing fits". More real listings would help shoppers more than any redesign.
- **Nobody has asked yet.** Every question so far is a test. The ledger keeps no shopper text, so learning from real requests means recording the job type, or asking people to opt in.
- **Reference gaps.** Some titles are only in their original language ("Il nome della rosa") and many lack an author, so a correct guess can still miss.
- **Free-plan processor time** is already tight because of password checks. Measure the two-step version before launch.
- **Models get retired.** The test set is what makes a swap safe.
- **Jev is an outside company.** It gets the shopper's question; see "What TypeSafe keeps" in `DEPLOY.md`.

## Decisions for the owner

1. Replace the chat panel with the Ask page?
2. Record that this supersedes "No chat/concierge port" in `P4-BOOKS-FINAL-PLAN.md` §14? That line is scoped to Act 1. §13 already plans a librarian that explains groupings, which step 3 delivers without the Agents SDK.
