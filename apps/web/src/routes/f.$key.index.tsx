import { createFileRoute } from '@tanstack/react-router'
import { LeadFormPage } from '~/components/LeadForm'

export const Route = createFileRoute('/f/$key/')({
  head: () => ({ meta: [{ title: 'Enquiry · DukaanDesk' }] }),
  component: () => <LeadFormPage formKey={Route.useParams().key} />,
})
