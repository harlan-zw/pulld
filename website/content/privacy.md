# Privacy

What this website, the Pulldemon program and our relay learn about you.

Pulldemon is made by [Harlan Wilton](https://harlanzw.com). Here, "we" means him.

## When you use the program

`npx pulldemon review` sends us nothing. It has no usage tracking.
Your AI provider receives your change under your own account and its terms.
[Where your code goes](/docs/where-your-code-goes/) lists what each party receives.

## When you connect GitHub through our relay

Our relay at `relay.pulld.dev` hands each review to your machine.

| What it receives | How long it stays |
| --- | --- |
| Your files. With your public key set, they are encrypted and we cannot read them | 15 minutes after upload |
| The repository name, the pull request title and the names of changed files | 24 hours after the review ends |
| The instructions, log lines and findings of the review. They can quote your code | 24 hours after the review ends |
| With the full setup: test output and proposed fixes, which are code | 24 hours after the job ends |
| The name of your computer | 30 days after you last use the relay |
| Your GitHub account number | 30 days after you last use the relay |

We started the 30 days at the end of 2026. If you stopped using the relay before that, we still have both.

[Connect GitHub](https://github.com/harlan-zw/pulld/blob/main/docs/guides/connect-github.md) sets your public key for you, in the variable `PULLD_PUBLIC_KEY`. Without it, the relay can read your files.

When you run `pulldemon login`, GitHub tells us your public account name and number. We use both to make a sign-in token for your machine, and we store the number.
The relay does not store your GitHub password or access token.

## When you visit this website

- We set no cookies and load no adverts.
- Cloudflare adds its [Web Analytics](https://developers.cloudflare.com/web-analytics/about/) script to each page. It counts visits and measures how fast a page loads. We see totals, such as visits by page, country, browser and the site that sent you. Cloudflare says that it does not collect personal data for this.
- Your browser stores the page colors and your scroll position.
- If you answer "How did your first review go?", we count the choice. We do not record who made it.
- The price section asks our relay for the current checkout link.

Cloudflare hosts the website and the relay. It processes your IP address and browser details to answer each request.
The relay keeps request logs for up to 7 days. They can hold your IP address.
See the [Cloudflare privacy policy](https://www.cloudflare.com/privacypolicy/).

## When you buy a key

Stripe runs the checkout and takes the payment. We never see your card number.
We can see your order in Stripe. It holds what you typed at checkout, such as your name, email address, country, phone number or business details.

We use your email address to send the key. Our relay keeps the order number for 90 days after it sent the key. It does not keep your address or your key.
See the [Link privacy policy](https://link.com/privacy).

## Delete your data

- Remove Pulldemon from your machine and from GitHub with [these steps](/docs/remove/).
- The relay deletes its records by itself at the times above.
- To ask about anything else, write on [Discord](https://discord.gg/275MBUBvgP). Say only that you have a privacy question, and we will continue in a private message.
