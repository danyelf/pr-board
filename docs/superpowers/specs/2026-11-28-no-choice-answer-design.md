# Answering a question with no choice

Issue: danyelf/pr-board#28. A small change.

## The problem

Each question on a card is a set of radio buttons with the default already picked, so Danyel can only send one of the offered choices. Often he wants none of them: the discussion should go somewhere else, and his note says where. There is no way to say that today. Every question also gets its own "file an issue" choice, which is too fine-grained: whether to move a topic to an issue is a call about the whole discussion, not one question.

## What changes

1. **Each question gets a last choice, "other: see note"**, in the place where "file an issue" sits today. Picking it means: none of these, read my note. The default stays whatever the session put in bold.

   ```
   1. Colour of the button?
      (•) red   ( ) green   ( ) other: see note
   2. Where does the link go?
      ( ) top   (•) bottom   ( ) other: see note
   [ note ................................ ] [Send]
   ```

2. **A note is required** when any question is answered "other: see note", in the same way "needs changes" requires one now. The form says so before sending, and the board refuses an answer without a note.

3. **"File an issue" is gone from the questions.** When Danyel wants a topic moved to an issue, he says so in the note. The pr-status skill tells sessions what to do when a note asks for that: file the issue with the question, its choices, any screenshots and a link back, then say so in the next status.

4. **What the session sees.** The watcher and the Mac service prompt print the question as `1. Colour of the button? → other: see note`. The skill's table of answers gets a row: *other: see note on a question* means no choice was made. Don't take the default; do what the note says about that question.

The wording "other: see note" was picked on the board over "none: see note" and "see note".

## Approaches considered

- **A "other: see note" choice on each question (picked).** It fits the radio buttons as they are. Each question gets its own answer, so he can settle question 1 and leave question 2 open. The answer is saved as a real value, so the board's rule of one answer per version still works.
- **Letting a question's pick be cleared** (click a picked choice again, or a small "clear" link). The control is hard to find. A question with nothing picked would be saved as a missing value. If every question were cleared, the board would treat the answer as a note on its own and would offer the questions again.
- **One switch for the whole card** ("ignore the choices, read my note"). It is easy to use but coarse. He can't settle some questions and leave others open, so the note would have to repeat the choices he did want.

For "file an issue": one card-level "move this to an issue" action was considered. It was dropped because the note already says this in his own words, and a button would be one more control that does what a sentence does.

## Details

- The value lives once in `src/shared/names.ts`, where `FILE_AN_ISSUE` is now, and the view adds it to every question the way it adds "file an issue" today.
- A "other: see note" answer can come with an approval. For example, "approve, build it" with question 2 left to the note is allowed.
- Answers sent before this change may still say "file an issue". They are still displayed as they were sent. New answers can't send that value.
- Left to the builder: refuse a `--question` whose choices include the text "other: see note", so a session's own choice can't be confused with it.
