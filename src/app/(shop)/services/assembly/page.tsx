import ServiceDetail, { getServiceMetadata } from "../service-detail";

const slug = "assembly";

export function generateMetadata() {
  return getServiceMetadata(slug);
}

export default function Page() {
  return <ServiceDetail slug={slug} />;
}
