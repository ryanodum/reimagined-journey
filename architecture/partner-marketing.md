# SendJim and NiceJob installations

Owners and administrators connect these services from the App Marketplace. Each installation belongs to one workspace, one provider account and an active authorizing member. The configuration page offers a local simulator and a live provider. Live credentials use the existing encrypted provider vault.

## SendJim

The live installation uses a Zapier catch hook connected to an authorized SendJim account. Create the Zap with a Catch Hook trigger, then branch on the payload’s `event`. Route `contact` to Create Contact, `customer_mail` to Send Mailing and `neighbor_mail` to Send Neighbor Mailing. Map the selected template, name, address and neighbor count. Use `event_id` as the deduplication key before the SendJim action. Paste the hook URL into the installation’s credential field. The URL must have the form `https://hooks.zapier.com/hooks/catch/<account>/<hook>/`. [SendJim’s Zapier integration](https://support.sendjim.com/sendjim-support/zapier/sendjim-integration)

Configure mail rules for posted payments or closed jobs. Each rule chooses its own template and recipient count. Physical mail requires an eligible contact with a single US destination. A successful Catch Hook response records **accepted**. The Zap’s task history and SendJim account show subsequent mailing or printing results. An interrupted dispatch enters **review** for inspection before another send. The simulator saves its exact payload under the installation so tests can inspect the intended address, template, event and count.

## NiceJob Reviews and Referrals

Set `FSM_NICEJOB_CLIENT_ID` and `FSM_NICEJOB_CLIENT_SECRET` to the integration’s registered credentials. Register the staff origin’s `/integrations/nicejob` and `/integrations/nicejob_sites` redirect URIs. The authorization code yields a refresh token. The connector exchanges the refresh token for an access token and resolves the attached NiceJob company through `GET /v2/company`. The review connection requires the company, people and enrollments scopes. The site connection uses the company scope. [NiceJob REST API reference](https://api.nicejob.com/docs/reference/rest/index.html)

A closed-job rule selects a campaign ID or the provider’s default Get Reviews campaign. The worker uses the contact’s saved provider mapping to create or update the NiceJob person and sends a campaign enrollment. A provider enrollment ID appears in delivery history. Contact suppression, source permissions, provider grant and current staff permissions are checked at dispatch.

## NiceJob Sites forms

Enter the exact HTTPS origin of the licensed website, copy the installation script from the staff workspace, and insert it after a native form marked with `data-fieldwork-nicejob`. The script reads `name` or `first_name` and `last_name`, `email`, optional `phone`, and `message` or `description`. Its submit listener sends the customer inquiry to the installation while the original form continues its normal action. Each request carries the website’s campaign attribution. Configure `FSM_PUBLIC_API_ORIGIN` to the public HTTPS API origin for production embeds.

The visitor receives an acceptance receipt. Matched clients, duplicate candidates and internal request IDs are visible only through authorized staff access. Saving the origin rotates the embed token. Disconnecting or deactivating the authorizing member invalidates it. Local tests use the actual script and HTTP submission route against a separate-origin simulated partner website.
