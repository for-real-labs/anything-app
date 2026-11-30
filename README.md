# Anything App

Create, revise, use, and save private mini apps on iPhone and iPad. Built with Expo SDK 57, React Native, Sign in with Apple, Supabase, Railway, and OpenAI GPT-6.2 Sol via the Responses API returning HTML/CSS/JavaScript.

## Development

Use Node 22.13 or later LTS. `npm ci`, `npm start`, `npm run typecheck`, `npm test`, and `npm --prefix server test`.

The three bundled starter apps work without an account. Creation requires Apple sign-in and an 18+ age declaration. New accounts receive 10 free credits; one creation or revision costs one credit. Failed jobs refund credits atomically. Operator-managed verified email allowances enable unlimited usage. No ads, analytics, subscriptions, or purchases.

App source and prompts sync to each private Supabase account. Mini app data is stored locally per account and app, capped at 200 KB. Generated code runs in an opaque sandboxed iframe with no native permissions or account credentials. A narrow validated storage bridge accepts only that app's key-value snapshot. Remote HTTPS libraries may require internet. Generated apps cannot install native apps, use camera/contacts/notifications, or make native purchases.

## Infrastructure

- [GitHub](https://github.com/for-real-labs/anything-app)
- [Railway](https://railway.com/project/267fdeb8-8b69-4b98-95ab-bf441530a1c7)
- API: https://app-api-production-e73b.up.railway.app
- [Supabase](https://supabase.com/dashboard/project/hhitfzxzxboakaefgzsv)
- [Expo](https://expo.dev/accounts/jjohnson5253/projects/anything-app)
- Bundle ID: `com.forreallabs.anythingapp`

Deploy with `npx @railway/cli up server --path-as-root --service app-api`. Secrets live only in Railway: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `OPENAI_API_KEY`, `APPLE_ONLY=true`. Public client settings are in `src/studio/config.ts`. Apply schema with `supabase db push`. Never commit credentials or private allowance email addresses.

The authenticated API exposes `/me`, `/apps`, `/generateApp`, `/jobs`, `/account/age`, `/reports`, and `/account`. Generation IDs are idempotent and jobs are claimed across workers; stale interrupted requests are refunded. App reports are private operator records; review unresolved `app_reports` promptly. There is no public sharing, social feed, or interaction between users. Library entries and universal links are private to their owner.

## Release

`npm run build:ios` and `npm run submit:ios`. Release evidence is in `app-store/`. Uploading is not App Review submission; verify Apple's actual review and TestFlight states.

Artwork is original SVG rendered by `npm run assets`. App Store feature images combine a continuous vector wallpaper with genuine native screenshots using `scripts/render-store.py` (Python with Pillow).

### Paid credit release

Apply `202611300001_paid_app_credits.sql` before deploying the updated backend.
Set an Anything App–specific OpenAI project key in Railway as `OPENAI_API_KEY`.
Generation uses Standard processing and medium reasoning. Version 1.1.0 requires
fresh consent to send prompts and revision source to OpenAI. Older app versions
need to update after the legacy generation route is retired. During App Review
keep `KEEP_LEGACY_GENERATION=true` for version 1.0, then remove it once 1.1
is publicly available. The two routes record the provider at reservation, so
retries and older apps cannot send prompts to a provider the user did not approve.

Existing starter builds and verified unlimited allowances are retained. Once
starter builds run out, a paid build reserves up to 130 credits, spends two
credits per cent of provider cost (rounded up), and returns the rest. Failed
jobs return the hold. Each paid credit covers up to half a cent of provider
cost. The margins below assume a 30% Apple commission and full redemption.
They cover model usage before other expenses. Verify net proceeds by
territory before expanding availability.

| Consumable product ID | U.S. price | Credits | Model-cost margin |
| --- | ---: | ---: | ---: |
| `com.forreallabs.anythingapp.credits.small` | $2.99 | 200 | 52.2% |
| `com.forreallabs.anythingapp.credits.large` | $9.99 | 1,000 | 28.5% |

Configure the consumables in App Store Connect and set the App Store Server
Notifications V2 URL to `/apple/notifications` on the API host. Enable
`APP_STORE_PURCHASES=true` after setup. For sandbox purchase testing, set
`APP_STORE_SANDBOX=true` on a separate backend and database. During App Review,
`APP_STORE_REVIEW_SANDBOX=true` also accepts Apple-signed sandbox receipts
on the review build's backend, limited to one grant per pack per app account.
Remove the review flag once the update is publicly available. Verify checkout,
an interrupted purchase, refund, and retry on iPhone/iPad before release.

### Credit purchase confirmation email

Set `CREDIT_EMAIL_API_KEY` to a send-only Resend key and `CREDIT_EMAIL_FROM` to a verified sender registered for Apple Private Email Relay. The API sends one credit confirmation after a verified production purchase. With either setting unset, Apple handles the purchase receipt.
