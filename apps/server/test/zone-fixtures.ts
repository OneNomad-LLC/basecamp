// A real-looking zone export from Vercel DNS, for the zone-file parser and the import tests (task 12.4).
export const vercelExport = `; Exported from Vercel DNS for grvwines.com
$ORIGIN grvwines.com.
$TTL 60
@\t60\tIN\tSOA\tns1.vercel-dns.com. hostmaster.vercel.com. (
\t\t2024010101 ; serial
\t\t7200       ; refresh
\t\t3600       ; retry
\t\t604800     ; expire
\t\t60 )       ; minimum
@\t60\tIN\tNS\tns1.vercel-dns.com.
@\t60\tIN\tNS\tns2.vercel-dns.com.
@\t60\tIN\tA\t76.76.21.21
www\t60\tIN\tCNAME\tcname.vercel-dns.com.
shop 300 IN CNAME shops.example-host.com.
@\t3600\tIN\tMX\t10 aspmx.l.google.com.
\t3600\tIN\tMX\t20 alt1.aspmx.l.google.com.
@\t60\tIN\tTXT\t"v=spf1 include:_spf.google.com ~all"
google._domainkey 60 IN TXT ( "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"
\t"MIIBCgKCAQEAxyz" )
_dmarc\t60\tIN\tTXT\t"v=DMARC1; p=none; rua=mailto:dmarc@grvwines.com"
@\t60\tIN\tCAA\t0 issue "letsencrypt.org"
_sip._tcp\t60\tIN\tSRV\t10 60 5060 sipserver.grvwines.com.
mail\t60\tIN\tAAAA\t2001:db8::25
old.grvwines.com.\t60\tIN\tA\t203.0.113.9
_acme-challenge 60 IN HTTPS 1 . alpn=h2
`;
