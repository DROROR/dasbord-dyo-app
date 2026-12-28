import { useEffect, useState, type ReactNode } from 'react'
import { ExternalLink, Globe, Loader2 } from 'lucide-react'
import { useLang } from '../../contexts/LanguageContext'
import { VCL_ORIGIN, getVclLeadRecord, vclMediaUrl, type VclLeadRecord } from '../../lib/vclLeads'

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">{title}</p>
      {children}
    </div>
  )
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 text-sm">
      <span className="shrink-0 text-gray-400">{label}</span>
      <span className="min-w-0 break-words text-end text-gray-700">{value}</span>
    </div>
  )
}

export function VclLeadPanel({ leadKey }: { leadKey: string }) {
  const { t, lang } = useLang()
  const [record, setRecord] = useState<VclLeadRecord | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    getVclLeadRecord(leadKey).then(
      result => { if (active) setRecord(result) },
      err => { if (active) setError(err instanceof Error ? err.message : String(err)) },
    )
    return () => { active = false }
  }, [leadKey])

  if (error) return <p className="py-8 text-center text-sm text-red-500">{error}</p>
  if (!record) return <div className="flex justify-center py-10"><Loader2 size={20} className="animate-spin text-gray-400" /></div>

  const brand = record.app?.brand
  const logo = vclMediaUrl(brand?.logo ?? '')
  const website = record.site || record.profile?.input?.link || ''
  const minutes = record.context.seconds < 60
    ? t(`${record.context.seconds} שניות`, `${record.context.seconds} sec`)
    : t(`${Math.round(record.context.seconds / 60)} דקות`, `${Math.round(record.context.seconds / 60)} min`)
  const channel = record.channel === 'remind'
    ? t('תזכורת', 'Reminder')
    : record.channel === 'special'
      ? t('צורך מיוחד', 'Special need')
      : 'WhatsApp'
  const date = (value: string) => new Date(value).toLocaleString(lang === 'he' ? 'he-IL' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3 rounded-xl border border-gray-100 bg-gray-50 p-3">
        {logo
          ? <img src={logo} alt="" className="size-12 shrink-0 rounded-lg bg-white object-contain" />
          : <div className="size-12 shrink-0 rounded-lg" style={{ background: brand?.primary || '#e5e7eb' }} />}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-gray-800">{record.businessName || brand?.name || record.name}</p>
          {website && (
            <a href={/^https?:\/\//.test(website) ? website : `https://${website}`} target="_blank" rel="noreferrer" className="mt-0.5 flex items-center gap-1 truncate text-xs text-primary" dir="ltr">
              <Globe size={12} className="shrink-0" />{website}
            </a>
          )}
          {brand?.primary && (
            <div className="mt-1.5 flex items-center gap-1.5" dir="ltr">
              {[brand.primary, brand.secondary].filter(Boolean).map(color => (
                <span key={color} className="flex items-center gap-1 text-xs text-gray-500">
                  <span className="size-3.5 rounded-full border border-black/10" style={{ background: color }} />{color}
                </span>
              ))}
            </div>
          )}
        </div>
        {record.app && (
          <a href={`${VCL_ORIGIN}/preview/?id=${record.id}`} target="_blank" rel="noreferrer" className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-semibold text-white hover:bg-primary/90">
            <ExternalLink size={13} />{t('תצוגת האפליקציה', 'App preview')}
          </a>
        )}
      </div>

      {record.answers.length > 0 && (
        <Section title={t('תשובות בשאלון', 'Questionnaire answers')}>
          <div className="space-y-2">
            {record.answers.map(answer => (
              <div key={answer.answerId} className="rounded-lg border border-gray-100 px-3 py-2">
                {answer.question && <p className="text-xs text-gray-400">{answer.question}</p>}
                <p className="text-sm font-medium text-gray-800">{answer.answer}</p>
              </div>
            ))}
          </div>
        </Section>
      )}

      {(record.about || record.specialNeed || record.brandLink || record.profile?.facts?.about) && (
        <Section title={t('על העסק', 'About the business')}>
          {record.about && <p className="whitespace-pre-wrap text-sm text-gray-700">{record.about}</p>}
          {record.specialNeed && <Row label={t('צורך מיוחד', 'Special need')} value={record.specialNeed} />}
          {record.brandLink && record.brandLink !== website && <Row label={t('קישור למותג', 'Brand link')} value={<span dir="ltr">{record.brandLink}</span>} />}
          {record.profile?.facts?.about && (
            <div className="rounded-lg bg-gray-50 px-3 py-2">
              <p className="text-xs text-gray-400">{t('סיכום AI מהאתר', 'AI summary from the website')}</p>
              <p className="text-sm text-gray-700">{record.profile.facts.about}</p>
            </div>
          )}
        </Section>
      )}

      {record.asked.length > 0 && (
        <Section title={t('שאלות ששאל', 'Questions they asked')}>
          {record.asked.map((item, index) => (
            <div key={index} className="rounded-lg border border-gray-100 px-3 py-2">
              <p className="text-sm font-medium text-gray-800">{item.question}</p>
              <p className="mt-0.5 text-xs text-gray-500">{item.answer}</p>
            </div>
          ))}
        </Section>
      )}

      <Section title={t('פרטי הביקור', 'Visit details')}>
        <Row label={t('תאריך', 'Date')} value={date(record.createdAt)} />
        <Row label={t('בחר', 'Chose')} value={record.remindAt ? `${channel} · ${date(record.remindAt)}` : channel} />
        <Row label={t('זמן בעמוד', 'Time on page')} value={minutes} />
        <Row label={t('גלש באפליקציה', 'Explored the app')} value={record.context.explored ? t('כן', 'Yes') : t('לא', 'No')} />
        <Row label={t('העלה לוגו', 'Uploaded a logo')} value={record.context.logoUploaded ? t('כן', 'Yes') : t('לא', 'No')} />
        {record.source && <Row label={t('מקור', 'Source')} value={record.source} />}
        {record.campaign && <Row label={t('קמפיין', 'Campaign')} value={record.campaign} />}
        {record.context.screen && <Row label={t('מסך', 'Screen')} value={<span dir="ltr">{record.context.screen}</span>} />}
        {record.context.referrer && <Row label={t('הגיע מ', 'Came from')} value={<span dir="ltr">{record.context.referrer}</span>} />}
      </Section>
    </div>
  )
}
