# Vinyl — Nyquist Sampling Theorem Demo

Interactive browser demo of the Nyquist sampling theorem. Drag a cutoff
line on a live frequency spectrum to set a target sample rate, and hear
what naive vs. properly-filtered downsampling sounds like.

## Local development

```sh
npm install
npm run dev        # http://localhost:5173
```

## Production build

```sh
npm run build      # outputs to dist/
npm run preview    # local preview of the built site
```

## Deploy to Cloudflare Pages

Deployment uses [Wrangler](https://developers.cloudflare.com/workers/wrangler/)
and the `wrangler.toml` in this repo.

### One-time setup

```sh
npx wrangler login                  # opens a browser to authenticate
npx wrangler pages project create vinyl \
    --production-branch=main         # creates the Pages project
```

You only need to do this once per Cloudflare account.

### Deploy

```sh
npm run deploy            # builds, then deploys to the production branch
npm run deploy:preview    # builds, then deploys to a "preview" branch
```

Each deploy prints the URL of the resulting Pages deployment. Production
deploys land on `<project>.pages.dev` (and any custom domain you've
attached in the Cloudflare dashboard); preview deploys get a unique
`<hash>.<project>.pages.dev` URL.

### Configuration

- `wrangler.toml` — Pages project config. `pages_build_output_dir = "dist"`
  tells Wrangler which directory to upload.
- No server routes or Functions are used; the site is fully static.
