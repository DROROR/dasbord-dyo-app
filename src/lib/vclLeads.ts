import { supabase } from './supabase'

export const VCL_ORIGIN = 'https://start.communitree.online'

export interface VclLeadRecord {
  id: string
  createdAt: string
  duplicate: boolean
  name: string
  phone: string
  channel: 'whatsapp' | 'remind' | 'special'
  remindAt: string | null
  businessName: string
  site: string
  brandLink: string
  leadType: string
  specialNeed: string
  source: string
  campaign: string
  bankVersion: number | null
  about: string
  answers: { questionId: string; question: string; answerId: string; answer: string }[]
  asked: { question: string; answer: string }[]
  context: {
    language: string
    page: string
    referrer: string
    userAgent: string
    screen: string
    seconds: number
    explored: boolean
    logoUploaded: boolean
  }
  app: {
    brand: { name: string; logo: string; primary: string; secondary: string; about: string; social: string[]; phone: string; whatsapp: string; email: string }
  } | null
  profile: { input?: { link?: string; about?: string }; facts?: { about?: string } } | null
}

export function vclMediaUrl(path: string): string {
  if (!path) return ''
  if (path.startsWith('/vcl/')) return `${VCL_ORIGIN}/api${path}`
  if (path.startsWith('images/')) return `${VCL_ORIGIN}/${path}`
  return path
}

export async function getVclLeadRecord(key: string): Promise<VclLeadRecord> {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('Please sign in again')
  const response = await fetch(`${VCL_ORIGIN}/api/vcl/lead-records/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${session.access_token}` },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.message || 'Could not load the VCL details')
  return body.data as VclLeadRecord
}
