# Risemend SEO check (GitHub Action)

Catches SEO regressions in pull requests before they reach production. For each path it
fetches the page on your preview deploy and on production, and reports what got worse:

- **critical:** the page stopped answering 200, or a `noindex` robots meta tag appeared
- **high:** a new redirect, the canonical moved (or points to another host), the title,
  structured data types or hreflang alternates disappeared
- **medium:** meta description or H1 removed, page language changed, main content shrank
  by more than half, a new medium-or-worse issue appeared on the page
- **info only:** `X-Robots-Tag: noindex` headers and robots.txt blocks on the preview host
  (preview hosts usually send them; they don't ship with your code)

The preview page is judged as the page it will become: a canonical pointing to the same
path on production counts as self-referencing.

Results go to the job summary, as annotations, and to one pull request comment that is
updated on every run. The step fails when anything reaches `fail-on` (default `critical`).

## Setup

1. In Risemend: **Settings → API → Create key**, tick **Inspect pages**, copy the key
   (Agency plan).
2. In GitHub: **Settings → Secrets and variables → Actions → New repository secret**,
   name `RISEMEND_API_KEY`.
3. Add a workflow:

```yaml
name: SEO check
on: pull_request
permissions:
  contents: read
  pull-requests: write # for the report comment
jobs:
  seo:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ... wait for your preview deploy and get its URL ...
      - uses: risemend/seo-check-action@v1.0.0
        with:
          api-key: ${{ secrets.RISEMEND_API_KEY }}
          preview-url: https://pr-${{ github.event.number }}.preview.example.com
          baseline-url: https://www.example.com
          paths: |
            /
            /pricing
            /blog/
          fail-on: high
```

## Inputs

| Input | Default | |
|---|---|---|
| `api-key` | (required) | Risemend API key with the `inspect` scope |
| `preview-url` | | Base URL of the deploy to check |
| `baseline-url` | | Base URL to compare with (usually production) |
| `paths` | `/` | One per line; joined to both base URLs |
| `urls` | | Extra absolute URLs checked without a baseline (their own issues are judged) |
| `fail-on` | `critical` | `critical`, `high`, `medium` or `never` |
| `lang` | `en` | Report language: `en` or `tr` |
| `comment` | `true` | Post/update the pull request comment |
| `github-token` | `github.token` | Token for the comment |
| `api-url` | `https://api.risemend.com/api/v1` | |

Outputs: `verdict` (`pass`, `warn`, `fail`), `failed`, `warned`.

## Limits

Each URL fetched (preview and baseline) costs one request of your organization's daily
API allowance; 20 pages per call, larger lists are split. Site-wide checks (sitemap,
internal links) need a full crawl and run in the Risemend app, not here.

No dependencies: GitHub runs `index.mjs` on Node 24.
