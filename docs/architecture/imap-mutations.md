# The mail server wins

Remit shows the mail that a mail server holds. The server has the truth, and Remit has a copy of it. Other mail programs change the same mail, and they don't know what Remit is doing.

These are the rules for everything that Remit changes there: moving, erasing and marking mail, changing folders, and sending. A change in the calendar of a provider follows them too.

## The three rules

**1. Whatever the server does wins.** That includes what other programs do there. When commands cross, the outcome is what the server does with them. Remit follows it, and adds no other check, lock, rename or repair for that.

**2. Fail fast: a failed action ends with one message, and nothing is kept to try it later.** Remit shows what the server has, so the person sees what is true and can try again.

**3. A crossing that nobody has met gets no code.** It gets no test either. Every check adds new cases, and those can cross too. There are two exceptions: a crossing that loses mail for good, and a security hole.

**"Not now" is a refusal too.** A mail server can refuse an account for now, because it used too much. The change ends like any other that failed. It is no wrong password, so the account stays signed in.

**Only a dropped connection gets one more try, at once.** A job that comes a second time was cut off. It changes nothing on the server any more, and only shows what the server has. A change whose job got lost ends the same way after an hour.

## What Remit keeps

**What the server has stands next to what the person wants.** For a mail, that is its folder and number on the server, next to the folder where the person sees it. For a folder, it is the path on the server, next to the path that the person wants. A person changes only the second one. Only an answer of the server changes the first. So Remit knows where a mail really is, also after a change that failed.

**What the server has can be read again. What a person made in Remit stays.** Accounts, sign-ins, settings, filters and drafts are on no mail server, so nothing can bring them back.

## Moving a mail

A move by hand, a move to Trash, a move by a filter and an undo are all the same job.

- **The job carries only the id of the mail.** It reads the rest when it runs. So a job that runs twice, late or out of order does no harm.
- **Remit first checks that the folder is still the same one.** When a folder is made again, its numbers start again, and an old number can be another mail.
- **When the server moves the mail, Remit stores the new place.** When the server refuses, or gives no answer, Remit shows the mail where the server has it and says "Not moved". It also reads both folders again, because a mail can have moved without an answer.
- **Once the server has answered, the job ends.** So one mail that can't move holds up no other mail.

## Changing many mails at once

A person can move, mark or delete every mail with the same properties. One job does that, and it has no limit on the number of mails.

- **The job covers the mail that was counted.** The question shows the number. Mail that arrives after the count stays as it is, also when it has an older date.
- **The job goes page by page.** The next page waits behind the changes of the one before it, in the same queue. So a big job goes as fast as the mail server does, and other work gets its turn in between.
- **A refusal ends the job.** That is any change to mail in the account that the server refused, or didn't answer. No next page starts, and Remit says so once. What was done stays done. A mail that another program took away is no refusal, so the job goes on.
- **A person can stop the job.** No next page starts. The page that runs now is still finished, and the job counts as stopped after that. What was done stays done, and changes that are on their way still go through.
- **A job that got stuck ends.** When nothing happened to it for an hour, the next look at it ends it with one message. What was done stays done, and the person can start again for the rest.
- **A delete like this only moves mail to Trash.** It leaves out mail that is in Trash already, and never erases.

## Erasing mail

Nobody can bring back a mail that was erased. That's why Remit checks here.

- **Only the mail that the person confirmed is erased.** Mail that arrived later stays.
- **Each mail is erased by its own number, in the folder where it was when the person confirmed.** Right before that, Remit looks once whether it is still that mail. When it isn't sure, the mail stays.
- **Mail that another program only marked as deleted stays.** Nobody asked Remit to erase it.

## Folders

- **Arriving mail wins over whatever Remit is doing to a folder.** It can come by delivery, by a rule or from another program, and it can make the folder again.
- **A delete is for the mail that the person deleted.** That mail goes first, the way the person chose. Then the folder goes, if it's empty. When a person deletes several folders, all of those deletes run, and none of them covers mail that arrived later.
- **When mail arrives in a folder that Remit deletes or has deleted, the folder and that mail are simply there, and Remit shows them.** That is no failed delete.
- **One check comes right before the delete of a folder.** The server deletes a folder with the mail in it ([RFC 9051, 6.3.5](https://www.rfc-editor.org/rfc/rfc9051#section-6.3.5)). So Remit first asks whether the folder holds mail, and when it does, Remit doesn't send the delete. The moment between that answer and the delete is left as it is, by decision.
- **A filter or a folder role can only point at a folder that the server has.** The server can still refuse a new folder, or give it another path.

## What the person sees

- **Read and star are what the server shows.** Remit sends the change and looks whether the server has it. When it doesn't, Remit takes over what the server has.
- **A mail leaves the list only after two complete answers of the server without it.** One answer can have a gap. An archived Gmail mail leaves only after a look in All Mail too.
- **A folder leaves the list only when the server says that it doesn't exist.**
- **Remit recognises a mail that moved only by proof:** the same sender, date, subject and size, or the same content. The Message-ID alone is no proof, because two different mails can have the same one.

## Sending

**A mail never goes out twice by itself.** Remit marks it as "sending" before it leaves. From the moment that it may have arrived, only the person can send it again. Nobody can take back a mail that arrived.

**A mail that surely didn't leave says "Not sent" at once.** A new sign-in or password sends nothing. The person presses Send again.

**Remit stores the copy in Sent once.** When that fails, the mail stays in the Outbox as sent, and says that its copy is missing.

## Calendars

Remit's own calendar and the calendar of a provider work through one interface. When the provider says that an event was changed there, or refuses a change, Remit reads the event again. It shows the provider's version and one error.

When the provider's answer gets lost, Remit looks once, right away, whether the change is there, and sends nothing. Then the change is saved, or it is put back. A second edit of the same event waits until the first one has ended.
