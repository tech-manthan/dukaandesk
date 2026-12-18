import { createFileRoute } from '@tanstack/react-router'
import { LeadFormPage } from '~/components/LeadForm'

// The variant that other websites put in an <iframe>: no page chrome. The node server allows
// framing (frame-ancestors *) only for this path.
export const Route = createFileRoute('/f/$key/embed')({
  head: () => ({ meta: [{ title: 'Enquiry' }] }),
  component: () => <LeadFormPage formKey={Route.useParams().key} embed />,
})
