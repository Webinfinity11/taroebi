import { Icon } from "@/components/Icon";
import { getContent } from "@/lib/content";
import { phoneList } from "@/lib/phones";

export async function ContactBox() {
  const { site } = await getContent();
  return (
    <div className="contactbox">
      <p>
        <Icon name="pin" /> {site.address}
      </p>
      {phoneList(site).map((p) => (
        <a key={p.tel} href={`tel:${p.tel}`}>
          <Icon name="phone" /> {p.label}
        </a>
      ))}
      <a href={`mailto:${site.email}`}>
        <Icon name="mail" /> {site.email}
      </a>
    </div>
  );
}
