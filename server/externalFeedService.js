import dotenv from 'dotenv';
dotenv.config();

/**
 * External Job Feed Aggregator Service for Nexo-Hire
 * Prioritize official company career pages & ATS feeds (Greenhouse, Lever),
 * blocking 3rd-party job board/aggregator redirects when DIRECT_CAREER_ONLY=true.
 */

const CACHE_TTL_SEARCH_MS = 5 * 60 * 1000;   // 5 minutes for query-based feeds
const CACHE_TTL_BOARD_MS = 15 * 60 * 1000;   // 15 minutes for ATS employer boards
const CACHE_TTL_JOOBLE_MS = 30 * 60 * 1000;  // 30 minutes to preserve Jooble 100 req/day free tier
const REQUEST_TIMEOUT_MS = 8000;

const SAFE_SLUG_RE = /^[a-zA-Z0-9_-]{1,120}$/;
const INDIA_LOCATION_RE = /\b(india|bengaluru|bangalore|pune|hyderabad|mumbai|bombay|delhi|ncr|new delhi|gurgaon|gurugram|noida|chennai|kolkata|ahmedabad|kochi|jaipur|chandigarh|indore|bhubaneswar|nagpur|surat|vadodara|thiruvananthapuram|trivandrum|coimbatore|lucknow|visakhapatnam|vizag|mysuru|mysore|karnataka|maharashtra|telangana|tamil nadu|uttar pradesh|haryana|kerala|gujarat|west bengal|rajasthan|odisha)\b/i;

// Known 3rd-party job board / aggregator domains excluded when direct company career URLs are required
const THIRD_PARTY_AGGREGATOR_HOSTS = [
  'jobsforceindia.com',
  'jooble.org',
  'indeed.com',
  'indeed.co.in',
  'naukri.com',
  'glassdoor.com',
  'glassdoor.co.in',
  'linkedin.com',
  'shine.com',
  'foundit.in',
  'monsterindia.com',
  'apna.co',
  'workindia.in',
  'internshala.com',
  'hirist.tech',
  'cutshort.io',
  'wellfound.com',
  'ziprecruiter.com'
];

const responseCache = new Map();
const jobByIdCache = new Map();

const joobleQuota = {
  date: new Date().toISOString().slice(0, 10),
  count: 0,
  dailyLimit: parseInt(process.env.JOOBLE_DAILY_LIMIT || '90', 10)
};

function getConfig() {
  const greenhouseBoards = (
    process.env.GREENHOUSE_BOARDS || 'groww,stripe,rubrik,coinbase,datadog,airbnb,gitlab,elastic,mongodb,okta'
  )
    .split(',')
    .map((s) => s.trim())
    .filter((s) => SAFE_SLUG_RE.test(s));

  const leverSites = (process.env.LEVER_SITES || 'meesho,cred,paytm')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => SAFE_SLUG_RE.test(s));

  const joobleApiKey = (process.env.JOOBLE_API_KEY || '').trim();
  const joobleBaseUrl = (process.env.JOOBLE_API_URL || 'https://jooble.org/api').replace(/\/+$/, '');
  const indiaOnly = process.env.FEED_INDIA_ONLY !== 'false';
  const directCareerOnly = process.env.DIRECT_CAREER_ONLY !== 'false';
  const enabled = process.env.EXTERNAL_FEEDS_ENABLED !== 'false';

  return { greenhouseBoards, leverSites, joobleApiKey, joobleBaseUrl, indiaOnly, directCareerOnly, enabled };
}

function getCache(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCache(key, data, ttlMs) {
  responseCache.set(key, {
    data,
    expiresAt: Date.now() + ttlMs
  });
}

function cacheJobItem(job) {
  if (job && job.id) {
    jobByIdCache.set(job.id, {
      data: job,
      expiresAt: Date.now() + CACHE_TTL_JOOBLE_MS
    });
  }
  return job;
}

/**
 * Enforce http/https only to neutralize javascript: / data: URLs from upstream feeds.
 */
export function sanitizeExternalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Ensures an application link goes directly to the employer's official career portal
 * or official ATS posting, rather than a 3rd-party job board or aggregator.
 */
export function isDirectCompanyCareerUrl(rawUrl) {
  const safe = sanitizeExternalUrl(rawUrl);
  if (!safe) return false;
  try {
    const hostname = new URL(safe).hostname.toLowerCase();
    return !THIRD_PARTY_AGGREGATOR_HOSTS.some(
      (blocked) => hostname === blocked || hostname.endsWith(`.${blocked}`)
    );
  } catch {
    return false;
  }
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&rsquo;|&lsquo;/gi, "'")
    .replace(/&rdquo;|&ldquo;/gi, '"')
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&bull;/gi, '•')
    .replace(/&#(\d+);/g, (_, num) => {
      const code = parseInt(num, 10);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&amp;/gi, '&');
}

/**
 * Convert HTML fragments/entities safely into clean formatted plain text.
 */
export function stripHtmlToText(input) {
  if (!input || typeof input !== 'string') return '';
  let text = decodeHtmlEntities(input);
  text = text
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n• ')
    .replace(/<\/\s*(p|div|li|h[1-6]|tr|ul|ol|section)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  text = decodeHtmlEntities(text);
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeJobType(rawType, title = '') {
  const combined = `${rawType || ''} ${title || ''}`.toLowerCase();
  if (combined.includes('intern')) return 'Internship';
  if (combined.includes('part-time') || combined.includes('part time')) return 'Part-time';
  if (combined.includes('contract') || combined.includes('temporary') || combined.includes('freelance')) return 'Contract';
  return 'Full-time';
}

function normalizeWorkMode(rawMode, locationText = '', title = '') {
  const combined = `${rawMode || ''} ${locationText || ''} ${title || ''}`.toLowerCase();
  if (combined.includes('hybrid')) return 'Hybrid';
  if (combined.includes('remote') || combined.includes('work from home') || combined.includes('wfh')) return 'Remote';
  return 'On-site';
}

function isFresherFriendlyText({ title = '', experience = '', jd = '', type = '' }) {
  if (type === 'Internship') return true;
  const combined = `${title} ${experience} ${jd}`.toLowerCase();
  return /\b(fresher|entry[- ]level|new grad|graduate|trainee|intern|0[-– ]?1\s*y|0[-– ]?2\s*y|up to 1|up to 2|junior|jr\.|associate)\b/i.test(combined);
}

function extractSkillTagsFromText(text = '') {
  const knownSkills = [
    'React', 'Next.js', 'TypeScript', 'JavaScript', 'Node.js', 'Python', 'Java',
    'Go', 'Golang', 'C++', 'SQL', 'PostgreSQL', 'MongoDB', 'AWS', 'GCP', 'Azure',
    'Docker', 'Kubernetes', 'Machine Learning', 'AI', 'DevOps', 'Spring Boot',
    'Django', 'FastAPI', 'Tailwind', 'GraphQL', 'REST API', 'Git', 'Cloud', 'Security'
  ];
  const lower = text.toLowerCase();
  const matched = [];
  for (const skill of knownSkills) {
    const escaped = skill.replace(/[.+*?^${}()|[\]\\]/g, '\\$&');
    const regex = skill.length <= 3
      ? new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i')
      : new RegExp(escaped, 'i');
    if (regex.test(lower)) {
      matched.push(skill);
    }
    if (matched.length >= 6) break;
  }
  return matched.join(', ');
}

function formatCompanyDisplay(slug) {
  const knownNames = {
    groww: 'Groww',
    stripe: 'Stripe',
    rubrik: 'Rubrik',
    coinbase: 'Coinbase',
    datadog: 'Datadog',
    airbnb: 'Airbnb',
    gitlab: 'GitLab',
    elastic: 'Elastic',
    mongodb: 'MongoDB',
    okta: 'Okta',
    meesho: 'Meesho',
    cred: 'CRED',
    paytm: 'Paytm',
    discord: 'Discord',
    palantir: 'Palantir'
  };
  if (knownNames[slug.toLowerCase()]) return knownNames[slug.toLowerCase()];
  return slug
    .split(/[-_]+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

// -----------------------------------------------------------------------------
// 1. JOBSFORCE INDIA ADAPTER (Included only if DIRECT_CAREER_ONLY=false or direct employer URL)
// -----------------------------------------------------------------------------
function normalizeJobsForceSummary(item, detail = null) {
  const locParts = [
    item.location?.city,
    item.location?.state,
    item.location?.country || 'India'
  ].filter(Boolean);

  let locationStr = locParts.join(', ') || 'India';
  if (item.location?.remote && !locationStr.toLowerCase().includes('remote')) {
    locationStr = `${locationStr} (Remote)`;
  }

  const normalizedType = normalizeJobType(item.job_type, item.title);
  const normalizedMode = normalizeWorkMode(item.work_mode, locationStr, item.title);
  const companyDisplay = item.hiring?.type === 'employer'
    ? (item.hiring.name || item.hiring.display || 'Employer')
    : (item.hiring?.display || 'JobsForce India (confidential client)');

  const salaryMin = item.salary?.min ?? null;
  const salaryMax = item.salary?.max ?? null;
  const salaryPeriod = item.salary?.period === 'yearly' ? 'Annual' : (item.salary?.period === 'monthly' ? 'Monthly' : 'Competitive');
  const salaryLabel = item.salary?.label || 'Competitive';

  const jdText = detail?.description || item.summary || '';
  const responsibilities = Array.isArray(detail?.responsibilities)
    ? detail.responsibilities.map((r) => `• ${r}`).join('\n')
    : '';
  const requirements = Array.isArray(detail?.qualifications)
    ? detail.qualifications.map((q) => `• ${q}`).join('\n')
    : '';
  const skillsList = Array.isArray(detail?.skills) && detail.skills.length > 0
    ? detail.skills.join(', ')
    : extractSkillTagsFromText(`${item.title} ${item.category || ''} ${jdText}`);

  const applyUrl = sanitizeExternalUrl(item.apply_url || item.url);

  const normalized = {
    id: `ext-jobsforce-${item.id}`,
    title: item.title || 'Open Role',
    company: companyDisplay,
    logo: null,
    location: locationStr,
    type: normalizedType,
    workplace: normalizedMode,
    salary: salaryLabel,
    salary_min: salaryMin,
    salary_max: salaryMax,
    salary_period: salaryPeriod,
    stipend: item.salary?.period === 'monthly' ? salaryLabel : null,
    experience: item.experience?.label || (item.experience?.fresher_friendly ? 'Fresher Friendly' : 'See description'),
    skills: skillsList,
    jd: jdText,
    responsibilities,
    requirements,
    openings: 1,
    created_at: item.posted_date || new Date().toISOString(),
    posting_date: item.posted_date || new Date().toISOString(),
    application_opening_date: item.posted_date || new Date().toISOString(),
    application_deadline: item.valid_through || null,
    application_method: 'external',
    external_application_url: applyUrl,
    internal_application_enabled: false,
    qualification: requirements || (item.category ? `Category: ${item.category}` : ''),
    eligible_branches: '',
    min_cgpa: null,
    status: 'published',
    is_expired: false,
    published: 1,
    source: 'jobsforce',
    source_label: 'JobsForce India',
    is_external: true,
    fresher_friendly: Boolean(item.experience?.fresher_friendly) || isFresherFriendlyText({
      title: item.title,
      experience: item.experience?.label,
      type: normalizedType
    })
  };

  return cacheJobItem(normalized);
}

async function fetchJobsForceIndia({ search = '', type = '', workplace = '', location = '', fresher = false } = {}) {
  const params = new URLSearchParams();
  params.set('per_page', '15');
  if (search) params.set('q', search.slice(0, 200));
  if (!search) params.set('category', 'IT');
  if (fresher) params.set('fresher', 'true');

  if (type) {
    const tMap = { 'Full-time': 'full-time', 'Internship': 'internship', 'Part-time': 'part-time', 'Contract': 'contract' };
    if (tMap[type]) params.set('job_type', tMap[type]);
  }
  if (workplace) {
    const wMap = { 'Remote': 'remote', 'Hybrid': 'hybrid', 'On-site': 'onsite' };
    if (wMap[workplace]) params.set('work_mode', wMap[workplace]);
  }
  if (location && !/^(remote|india)$/i.test(location.trim())) {
    params.set('city', location.trim().slice(0, 80));
  }

  const cacheKey = `jobsforce:${params.toString()}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const res = await fetch(`https://jobsforceindia.com/api/public/v1/jobs?${params.toString()}`, {
    headers: { 'Accept': 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`JobsForce India HTTP ${res.status}`);

  const payload = await res.json();
  const items = Array.isArray(payload.results) ? payload.results : [];
  const normalized = items.map((item) => normalizeJobsForceSummary(item));
  setCache(cacheKey, normalized, CACHE_TTL_SEARCH_MS);
  return normalized;
}

async function fetchJobsForceDetail(slug) {
  if (!SAFE_SLUG_RE.test(slug)) return null;
  const cacheKey = `jobsforce:detail:${slug}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const res = await fetch(`https://jobsforceindia.com/api/public/v1/jobs/${encodeURIComponent(slug)}`, {
    headers: { 'Accept': 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!res.ok) return null;
  const detail = await res.json();
  const normalized = normalizeJobsForceSummary(detail, detail);
  setCache(cacheKey, normalized, CACHE_TTL_BOARD_MS);
  return normalized;
}

// -----------------------------------------------------------------------------
// 2. GREENHOUSE OFFICIAL CAREER BOARD ADAPTER (Direct Company Career Portals)
// -----------------------------------------------------------------------------
function normalizeGreenhouseJob(boardToken, job, fullDetail = false) {
  const locName = job.location?.name || (job.offices?.[0]?.location || job.offices?.[0]?.name) || 'See official page';
  const rawCompany = job.company_name || formatCompanyDisplay(boardToken);
  const company = rawCompany.replace(/\s+job\s+board$/i, '').trim() || formatCompanyDisplay(boardToken);
  const jdText = job.content ? stripHtmlToText(job.content) : '';
  const normalizedType = normalizeJobType('', job.title);
  const normalizedMode = normalizeWorkMode('', locName, job.title);
  const deptText = Array.isArray(job.departments) ? job.departments.map((d) => d.name).filter(Boolean).join(', ') : '';
  const skills = extractSkillTagsFromText(`${job.title} ${deptText} ${jdText}`) || deptText;

  const item = {
    id: `ext-greenhouse-${boardToken}__${job.id}`,
    title: job.title || 'Open Position',
    company,
    logo: null,
    location: locName,
    type: normalizedType,
    workplace: normalizedMode,
    salary: 'Competitive (Official Career Page)',
    salary_min: null,
    salary_max: null,
    salary_period: 'Annual',
    stipend: null,
    experience: isFresherFriendlyText({ title: job.title, jd: jdText, type: normalizedType }) ? 'Entry / Early Career' : 'See official career page',
    skills,
    jd: jdText || `Explore this official ${company} opening directly on the company career portal.`,
    responsibilities: '',
    requirements: '',
    openings: 1,
    created_at: job.first_published || job.updated_at || new Date().toISOString(),
    posting_date: job.first_published || job.updated_at || new Date().toISOString(),
    application_opening_date: job.first_published || job.updated_at || new Date().toISOString(),
    application_deadline: job.application_deadline || null,
    application_method: 'external',
    external_application_url: sanitizeExternalUrl(job.absolute_url),
    internal_application_enabled: false,
    qualification: deptText ? `Department: ${deptText}` : '',
    eligible_branches: '',
    min_cgpa: null,
    status: 'published',
    is_expired: false,
    published: 1,
    source: 'greenhouse',
    source_label: `Official Career · ${company}`,
    is_external: true,
    fresher_friendly: isFresherFriendlyText({ title: job.title, jd: jdText, type: normalizedType })
  };

  if (fullDetail) cacheJobItem(item);
  return item;
}

async function fetchGreenhouseBoard(boardToken) {
  if (!SAFE_SLUG_RE.test(boardToken)) return [];
  const cacheKey = `greenhouse:list:${boardToken}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  // Fetch lightweight list without full HTML bodies so large boards (Stripe/Okta) load cleanly in <500ms
  const res = await fetch(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardToken)}/jobs`, {
    headers: { 'Accept': 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (!res.ok) {
    throw new Error(`Greenhouse (${boardToken}) HTTP ${res.status}`);
  }

  const data = await res.json();
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  const normalized = jobs.map((j) => normalizeGreenhouseJob(boardToken, j, false));
  setCache(cacheKey, normalized, CACHE_TTL_BOARD_MS);
  return normalized;
}

async function fetchGreenhouseDetail(boardToken, jobId) {
  if (!SAFE_SLUG_RE.test(boardToken) || !/^\d+$/.test(String(jobId))) return null;

  const cacheKey = `greenhouse:detail:${boardToken}__${jobId}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const res = await fetch(
    `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardToken)}/jobs/${encodeURIComponent(jobId)}`,
    {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    }
  );
  if (!res.ok) return null;
  const raw = await res.json();
  const detailed = normalizeGreenhouseJob(boardToken, raw, true);
  setCache(cacheKey, detailed, CACHE_TTL_BOARD_MS);
  return detailed;
}

// -----------------------------------------------------------------------------
// 3. LEVER OFFICIAL CAREER POSTINGS ADAPTER (Direct Company Career Portals)
// -----------------------------------------------------------------------------
function normalizeLeverPosting(siteSlug, post) {
  const company = formatCompanyDisplay(siteSlug);
  const locName = post.categories?.location
    || (Array.isArray(post.categories?.allLocations) ? post.categories.allLocations[0] : '')
    || (post.country === 'IN' ? 'India' : 'Remote / Global');

  const normalizedType = normalizeJobType(post.categories?.commitment, post.text);
  const normalizedMode = normalizeWorkMode(post.workplaceType, locName, post.text);

  let salaryLabel = 'Competitive (Official Career Page)';
  if (post.salaryRange && (post.salaryRange.min || post.salaryRange.max)) {
    const cur = post.salaryRange.currency || '';
    const min = post.salaryRange.min ? post.salaryRange.min.toLocaleString() : '';
    const max = post.salaryRange.max ? post.salaryRange.max.toLocaleString() : '';
    const interval = post.salaryRange.interval || '';
    salaryLabel = `${cur} ${min}${min && max ? '–' : ''}${max} ${interval}`.trim();
  }

  const jdText = (post.descriptionBodyPlain || post.descriptionPlain || stripHtmlToText(post.description || '')).trim();
  const respParts = [];
  const reqParts = [];

  if (Array.isArray(post.lists)) {
    for (const block of post.lists) {
      const cleanBlockText = stripHtmlToText(block.content || '');
      if (!cleanBlockText) continue;
      const heading = block.text || '';
      if (/need|qualif|require|skill|must|bring|expect/i.test(heading)) {
        reqParts.push(`${heading}:\n${cleanBlockText}`);
      } else {
        respParts.push(`${heading}:\n${cleanBlockText}`);
      }
    }
  }

  const teamDept = [post.categories?.department, post.categories?.team].filter(Boolean).join(' · ');
  const skills = extractSkillTagsFromText(`${post.text} ${jdText} ${reqParts.join(' ')}`) || post.categories?.team || '';
  const createdIso = post.createdAt ? new Date(post.createdAt).toISOString() : new Date().toISOString();

  const item = {
    id: `ext-lever-${siteSlug}__${post.id}`,
    title: post.text || 'Open Role',
    company,
    logo: null,
    location: post.country === 'IN' && !/india/i.test(locName) ? `${locName}, India` : locName,
    type: normalizedType,
    workplace: normalizedMode,
    salary: salaryLabel,
    salary_min: post.salaryRange?.min ?? null,
    salary_max: post.salaryRange?.max ?? null,
    salary_period: post.salaryRange?.interval || 'Annual',
    stipend: null,
    experience: isFresherFriendlyText({ title: post.text, jd: reqParts.join(' '), type: normalizedType }) ? 'Entry / Early Career' : 'See official career page',
    skills,
    jd: jdText,
    responsibilities: respParts.join('\n\n'),
    requirements: reqParts.join('\n\n'),
    openings: 1,
    created_at: createdIso,
    posting_date: createdIso,
    application_opening_date: createdIso,
    application_deadline: null,
    application_method: 'external',
    external_application_url: sanitizeExternalUrl(post.applyUrl || post.hostedUrl),
    internal_application_enabled: false,
    qualification: teamDept ? `Team / Department: ${teamDept}` : '',
    eligible_branches: '',
    min_cgpa: null,
    status: 'published',
    is_expired: false,
    published: 1,
    source: 'lever',
    source_label: `Official Career · ${company}`,
    is_external: true,
    fresher_friendly: isFresherFriendlyText({ title: post.text, jd: `${jdText} ${reqParts.join(' ')}`, type: normalizedType })
  };

  return cacheJobItem(item);
}

async function fetchLeverSite(siteSlug) {
  if (!SAFE_SLUG_RE.test(siteSlug)) return [];
  const cacheKey = `lever:${siteSlug}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const res = await fetch(`https://api.lever.co/v0/postings/${encodeURIComponent(siteSlug)}?mode=json&limit=100`, {
    headers: { 'Accept': 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (!res.ok) {
    throw new Error(`Lever (${siteSlug}) HTTP ${res.status}`);
  }

  const postings = await res.json();
  const normalized = (Array.isArray(postings) ? postings : []).map((p) => normalizeLeverPosting(siteSlug, p));
  setCache(cacheKey, normalized, CACHE_TTL_BOARD_MS);
  return normalized;
}

async function fetchLeverDetail(siteSlug, postingId) {
  if (!SAFE_SLUG_RE.test(siteSlug) || !SAFE_SLUG_RE.test(postingId)) return null;

  const cachedSite = getCache(`lever:${siteSlug}`);
  if (cachedSite) {
    const found = cachedSite.find((j) => j.id === `ext-lever-${siteSlug}__${postingId}`);
    if (found) return found;
  }

  const res = await fetch(
    `https://api.lever.co/v0/postings/${encodeURIComponent(siteSlug)}/${encodeURIComponent(postingId)}?mode=json`,
    {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    }
  );
  if (!res.ok) return null;
  const raw = await res.json();
  return normalizeLeverPosting(siteSlug, raw);
}

// -----------------------------------------------------------------------------
// 4. JOOBLE ADAPTER (Included only if DIRECT_CAREER_ONLY=false and non-aggregator link)
// -----------------------------------------------------------------------------
function normalizeJoobleJob(j) {
  const safeId = String(j.id || Buffer.from(`${j.title}-${j.link}`).toString('base64url').slice(0, 24))
    .replace(/[^a-zA-Z0-9_-]/g, '');

  const normalizedType = normalizeJobType(j.type, j.title);
  const cleanSnippet = stripHtmlToText(j.snippet || '');
  const loc = j.location || 'India';
  const normalizedMode = normalizeWorkMode(j.type, loc, `${j.title} ${cleanSnippet}`);

  const item = {
    id: `ext-jooble-${safeId}`,
    title: j.title || 'Job Opportunity',
    company: j.company || j.source || 'Partner Employer',
    logo: null,
    location: loc,
    type: normalizedType,
    workplace: normalizedMode,
    salary: j.salary || 'Competitive',
    salary_min: null,
    salary_max: null,
    salary_period: 'Annual',
    stipend: null,
    experience: isFresherFriendlyText({ title: j.title, jd: cleanSnippet, type: normalizedType }) ? 'Fresher / Entry Level' : 'See description',
    skills: extractSkillTagsFromText(`${j.title} ${cleanSnippet}`),
    jd: cleanSnippet || 'View full job requirements on the official portal.',
    responsibilities: '',
    requirements: '',
    openings: 1,
    created_at: j.updated || new Date().toISOString(),
    posting_date: j.updated || new Date().toISOString(),
    application_opening_date: j.updated || new Date().toISOString(),
    application_deadline: null,
    application_method: 'external',
    external_application_url: sanitizeExternalUrl(j.link),
    internal_application_enabled: false,
    qualification: j.source ? `Sourced via ${j.source}` : '',
    eligible_branches: '',
    min_cgpa: null,
    status: 'published',
    is_expired: false,
    published: 1,
    source: 'jooble',
    source_label: 'Jooble',
    is_external: true,
    fresher_friendly: isFresherFriendlyText({ title: j.title, jd: cleanSnippet, type: normalizedType })
  };

  return cacheJobItem(item);
}

async function fetchJoobleJobs({ search = '', location = '', fresher = false } = {}) {
  const { joobleApiKey, joobleBaseUrl } = getConfig();
  if (!joobleApiKey) return [];

  const today = new Date().toISOString().slice(0, 10);
  if (joobleQuota.date !== today) {
    joobleQuota.date = today;
    joobleQuota.count = 0;
  }

  const keywords = search.trim() || (fresher ? 'software engineer fresher internship' : 'software developer');
  const loc = location.trim() || 'India';
  const cacheKey = `jooble:${keywords.toLowerCase()}|${loc.toLowerCase()}`;

  const cached = getCache(cacheKey);
  if (cached) return cached;

  if (joobleQuota.count >= joobleQuota.dailyLimit) return [];

  joobleQuota.count += 1;
  const res = await fetch(`${joobleBaseUrl}/${encodeURIComponent(joobleApiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ keywords, location: loc, page: 1, ResultOnPage: 15 }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (!res.ok) throw new Error(`Jooble HTTP ${res.status}`);

  const data = await res.json();
  const list = Array.isArray(data.jobs) ? data.jobs : [];
  const normalized = list.map(normalizeJoobleJob);
  setCache(cacheKey, normalized, CACHE_TTL_JOOBLE_MS);
  return normalized;
}

// -----------------------------------------------------------------------------
// UNIFIED DIRECT-CAREER EXTERNAL FEED QUERY & FILTERING
// -----------------------------------------------------------------------------
function matchesCommonFilters(job, { search = '', type = '', workplace = '', location = '', fresher = false, indiaOnly = true, directCareerOnly = true } = {}) {
  if (directCareerOnly && !isDirectCompanyCareerUrl(job.external_application_url)) {
    return false;
  }

  if (indiaOnly && (job.source === 'greenhouse' || job.source === 'lever')) {
    const locMatchesIndia = INDIA_LOCATION_RE.test(job.location || '');
    const userRequestedForeignLoc = location && !INDIA_LOCATION_RE.test(location) && !/^remote$/i.test(location);
    if (!userRequestedForeignLoc && !locMatchesIndia) {
      return false;
    }
  }

  if (type && job.type !== type) return false;
  if (workplace && job.workplace !== workplace) return false;
  if (fresher && !job.fresher_friendly) return false;

  if (location) {
    const locTerm = location.trim().toLowerCase();
    const locHaystack = `${job.location || ''} ${job.workplace || ''}`.toLowerCase();
    if (!locHaystack.includes(locTerm)) return false;
  }

  if (search) {
    const term = search.trim().toLowerCase();
    const haystack = `${job.title} ${job.company} ${job.skills} ${job.jd} ${job.location}`.toLowerCase();
    if (!haystack.includes(term)) return false;
  }

  return true;
}

function interleaveJobs(jobs, limit = 60) {
  const buckets = new Map();
  for (const job of jobs) {
    const bucketKey = (job.source === 'greenhouse' || job.source === 'lever')
      ? `${job.source}:${job.company}`
      : job.source;
    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push(job);
  }

  for (const list of buckets.values()) {
    list.sort((a, b) => new Date(b.posting_date || 0) - new Date(a.posting_date || 0));
  }

  const ordered = [];
  const keys = Array.from(buckets.keys());
  let idx = 0;

  while (ordered.length < limit) {
    let addedInPass = false;
    for (const k of keys) {
      const list = buckets.get(k);
      if (idx < list.length) {
        const full = list[idx];
        ordered.push({
          ...full,
          jd: full.jd && full.jd.length > 360 ? `${full.jd.slice(0, 357)}...` : full.jd,
          responsibilities: '',
          requirements: ''
        });
        addedInPass = true;
        if (ordered.length >= limit) break;
      }
    }
    if (!addedInPass) break;
    idx += 1;
  }

  return ordered;
}

export const externalFeedService = {
  getFeedSourcesStatus() {
    const cfg = getConfig();
    const sources = [
      {
        id: 'nexohire',
        name: 'Nexo-Hire Verified',
        configured: true,
        requiresKey: false,
        description: 'Curated Nexo-Hire roles & official campus recruitment drives'
      },
      {
        id: 'greenhouse',
        name: 'Company Career Sites (Greenhouse)',
        configured: cfg.enabled && cfg.greenhouseBoards.length > 0,
        requiresKey: false,
        boards: cfg.greenhouseBoards,
        description: `Direct official company career portals (${cfg.greenhouseBoards.join(', ')})`
      },
      {
        id: 'lever',
        name: 'Company Career Sites (Lever)',
        configured: cfg.enabled && cfg.leverSites.length > 0,
        requiresKey: false,
        sites: cfg.leverSites,
        description: `Direct official company application portals (${cfg.leverSites.join(', ')})`
      }
    ];

    if (!cfg.directCareerOnly) {
      sources.push(
        {
          id: 'jobsforce',
          name: 'JobsForce India',
          configured: cfg.enabled,
          requiresKey: false,
          description: 'India-focused job listings'
        },
        {
          id: 'jooble',
          name: 'Jooble India',
          configured: cfg.enabled && Boolean(cfg.joobleApiKey),
          requiresKey: true,
          dailyUsage: joobleQuota.count,
          dailyLimit: joobleQuota.dailyLimit,
          description: cfg.joobleApiKey
            ? 'Live Jooble keyword & India location search active'
            : 'Add JOOBLE_API_KEY in .env to enable'
        }
      );
    }

    return {
      enabled: cfg.enabled,
      indiaOnly: cfg.indiaOnly,
      directCareerOnly: cfg.directCareerOnly,
      sources
    };
  },

  async searchExternalJobs({ search = '', type = '', workplace = '', location = '', source = '', fresher = false, limit = 60 } = {}) {
    const cfg = getConfig();
    if (!cfg.enabled) return [];

    if (source === 'nexohire' || source === 'placiobridge') return [];

    // When DIRECT_CAREER_ONLY=true, only query direct official employer feeds (Greenhouse & Lever)
    const wantJobsForce = !cfg.directCareerOnly && (!source || source === 'jobsforce');
    const wantJooble = !cfg.directCareerOnly && (!source || source === 'jooble');
    const wantGreenhouse = !source || source === 'greenhouse';
    const wantLever = !source || source === 'lever';

    const tasks = [];

    if (wantJobsForce) {
      tasks.push(
        fetchJobsForceIndia({ search, type, workplace, location, fresher })
          .catch((err) => {
            console.warn('[FEED] JobsForce India fetch failed:', err.message);
            return [];
          })
      );
    }

    if (wantGreenhouse && cfg.greenhouseBoards.length > 0) {
      for (const board of cfg.greenhouseBoards) {
        tasks.push(
          fetchGreenhouseBoard(board)
            .catch((err) => {
              console.warn(`[FEED] Greenhouse (${board}) fetch failed:`, err.message);
              return [];
            })
        );
      }
    }

    if (wantLever && cfg.leverSites.length > 0) {
      for (const site of cfg.leverSites) {
        tasks.push(
          fetchLeverSite(site)
            .catch((err) => {
              console.warn(`[FEED] Lever (${site}) fetch failed:`, err.message);
              return [];
            })
        );
      }
    }

    if (wantJooble && cfg.joobleApiKey) {
      tasks.push(
        fetchJoobleJobs({ search, location, fresher })
          .catch((err) => {
            console.warn('[FEED] Jooble fetch failed:', err.message);
            return [];
          })
      );
    }

    const settled = await Promise.allSettled(tasks);
    const merged = [];
    const seenIds = new Set();

    for (const outcome of settled) {
      if (outcome.status !== 'fulfilled' || !Array.isArray(outcome.value)) continue;
      for (const job of outcome.value) {
        if (!job || !job.id || seenIds.has(job.id)) continue;
        if (matchesCommonFilters(job, {
          search,
          type,
          workplace,
          location,
          fresher,
          indiaOnly: cfg.indiaOnly,
          directCareerOnly: cfg.directCareerOnly
        })) {
          seenIds.add(job.id);
          merged.push(job);
        }
      }
    }

    const boundedLimit = Math.min(120, Math.max(1, parseInt(limit, 10) || 60));
    return interleaveJobs(merged, boundedLimit);
  },

  async getExternalJobById(id) {
    if (!id || typeof id !== 'string' || !id.startsWith('ext-')) return null;

    if (id.startsWith('ext-jobsforce-')) {
      const slug = id.slice('ext-jobsforce-'.length);
      if (!SAFE_SLUG_RE.test(slug)) return null;
      const detail = await fetchJobsForceDetail(slug).catch(() => null);
      if (detail) return detail;
    }

    if (id.startsWith('ext-greenhouse-')) {
      const rest = id.slice('ext-greenhouse-'.length);
      const [boardToken, jobId] = rest.split('__');
      if (boardToken && jobId && SAFE_SLUG_RE.test(boardToken) && /^\d+$/.test(jobId)) {
        const detail = await fetchGreenhouseDetail(boardToken, jobId).catch(() => null);
        if (detail) return detail;
      }
    }

    if (id.startsWith('ext-lever-')) {
      const rest = id.slice('ext-lever-'.length);
      const [siteSlug, postingId] = rest.split('__');
      if (siteSlug && postingId && SAFE_SLUG_RE.test(siteSlug) && SAFE_SLUG_RE.test(postingId)) {
        const detail = await fetchLeverDetail(siteSlug, postingId).catch(() => null);
        if (detail) return detail;
      }
    }

    const cached = jobByIdCache.get(id);
    if (cached && Date.now() <= cached.expiresAt) {
      return cached.data;
    }

    return null;
  }
};
