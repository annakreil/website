# The server behind annakreil.com/edit/

The website itself is just files on GitHub. This small program runs on
Cloudflare (the free plan is enough). It checks the editor password and saves
Anna's changes into the website repository. The live site updates by itself a
minute or two after each save.

## The two secrets

They are stored only at Cloudflare. Never write them into a file here: this
repository is public.

| Name | What it is |
| --- | --- |
| `EDITOR_PASSWORD` | The password for the editor. At least 12 characters, better five or more random words: whoever has it can change the website. |
| `GITHUB_TOKEN` | The key that lets this program save to the website repository. |

### Making the GitHub token

Sign in to GitHub **as annakreil** (no other account can make this one).

1. Open <https://github.com/settings/personal-access-tokens/new>.
2. Name it `website editor` and choose how long it is valid. Put the end date
   in your calendar.
3. Repository access: **Only select repositories**, then `annakreil/website`.
4. Repository permissions: **Contents: Read and write**. Leave the rest alone.
5. Generate it and copy it right away. GitHub shows it only once.

## Putting it online

**With the button.** Open the link below, sign in to Cloudflare, and fill in
the two secrets when asked. Cloudflare also makes its own copy of this folder
in the GitHub account you connect.

<https://deploy.workers.cloudflare.com/?url=https://github.com/annakreil/website/tree/main/editor-api>

**Or from a computer with Node.js,** inside this folder:

```
npm install
npx wrangler login
npm run deploy
npx wrangler secret put EDITOR_PASSWORD
npx wrangler secret put GITHUB_TOKEN
```

Either way you get an address like
`https://annakreil-editor.<something>.workers.dev`. Put it between the quotes
in `edit/config.js` and push that to `main`. Until then the editor says it
isn't connected yet.

The button makes a copy of this folder, so later changes to `src/worker.js`
here don't reach Cloudflare by themselves. With the second way, run
`npm run deploy` again.

## Changing the password

1. In the Cloudflare dashboard, open **Workers & Pages**, then
   **annakreil-editor**, then **Settings**, then **Variables and Secrets**.
2. Edit `EDITOR_PASSWORD`, enter the new one and press **Deploy**.

Everyone who was signed in has to sign in again. Do this too if the password
ever got into the wrong hands.

## Renewing the GitHub token

When the token runs out, the editor stops loading and saving. The website
stays online.

1. As annakreil, open <https://github.com/settings/personal-access-tokens>,
   click the token and choose **Regenerate token**. Copy the new one.
2. Put it into `GITHUB_TOKEN` at Cloudflare, in the same place as the password.

## If something is wrong

| The server says | Meaning |
| --- | --- |
| `not_configured` | A secret is missing, or the password is shorter than 12 characters. |
| `github_token` | The token ran out or may not write to the repository. Renew it. |
| `github_error` | GitHub had a problem. Try again in a few minutes. |
| `too_many_attempts` | Too many sign-ins from one place. Wait a minute. |
| `changed_elsewhere` | The website was changed somewhere else in the meantime. Nothing was overwritten; reload the editor. |

## For developers

`npm test` runs the tests. `node test/serve.js` runs everything on your own
computer against a fake GitHub; the top of that file explains how.
