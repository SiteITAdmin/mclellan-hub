// Douglas's CV as published on douglas.mclellan.scot (from "Douglas McLellan CV.pdf", Dec 2026).
// The page, the CV download and the public chat all read from here, so a CV change is one edit.

const DOUGLAS_CV = Object.freeze({
  name: 'Douglas McLellan',
  title: 'Senior M365 Collaboration & AI Lead',
  employer: 'Beacon Hospital',
  location: 'Dublin',
  citizenship: 'Irish citizen',
  email: 'douglas@mclellan.scot',
  phone: '089 600 3148',
  linkedin: 'https://www.linkedin.com/in/douglasmclellan',
  pdfPath: 'content/douglas-mclellan-cv.pdf',
  pdfName: 'Douglas McLellan CV.pdf',
  promise: 'I make secure platforms usable, with clear standards, runbooks and adoption that lasts.',
  profile: [
    'Microsoft 365 and end-user computing lead with almost seven years running Microsoft 365, Intune and Entra ID estates in healthcare, international sport and multi-site organisations.',
    'I currently lead the Microsoft 365 rollout, governance and Copilot adoption at Beacon Hospital, and I am the senior escalation point for complex Microsoft 365, licensing and access issues.',
    'I have line-managed a team of four as part of a senior management team, and mentored IT contacts across Cricket Ireland’s provincial unions without direct authority.',
  ],
  skills: [
    {
      area: 'Endpoint & identity',
      items: ['Windows Autopilot', 'Intune (MDM/MAM, compliance policies, BitLocker)', 'Company Portal', 'Android and iOS', 'Entra ID', 'Conditional Access', 'MFA', 'Joiner/mover/leaver automation'],
    },
    {
      area: 'Microsoft 365 services',
      items: ['Exchange Online', 'Teams', 'SharePoint Online', 'OneDrive', 'Licensing (E3, F3, Copilot, Project, Visio)'],
    },
    {
      area: 'Security & compliance',
      items: ['Purview (content search, eDiscovery, sensitive information)', 'DMARC', 'GDPR and subject access requests', 'Vendor security assessment'],
    },
    {
      area: 'Automation & reporting',
      items: ['Power Automate', 'Power Apps', 'SharePoint Lists', 'Power BI', 'DOMO'],
    },
    {
      area: 'Service leadership',
      items: ['Senior escalation point', 'Line management and mentoring', 'Leading without formal authority', 'Managing external IT providers and vendors', 'Documentation and runbooks', 'User training'],
    },
  ],
  experience: [
    {
      employer: 'Beacon Hospital',
      place: 'Dublin',
      from: 'Mar 2026',
      to: null,
      startYear: 2026.17,
      roles: [
        { title: 'Senior M365 Collaboration & AI Lead', dates: 'Oct 2026 – present' },
        { title: 'M365 Administrator', dates: 'Mar – Oct 2026' },
      ],
      roleNote: 'Promoted from M365 Administrator',
      points: [
        'Lead the hospital’s move to Microsoft 365 across Teams, SharePoint, OneDrive, Exchange Online, Entra ID and Intune, rolling services out group by group – for example, Teams for E3 users with 30-day chat retention and external chat blocked.',
        'Act as the senior escalation point for Microsoft 365 helpdesk calls, resolving complex licensing, mailbox, storage and access issues the service desk cannot.',
        'Act as the escalation and platform contact for the hospital’s data analysts, supporting their Power BI reporting along with data access, form governance and Purview questions about audit data.',
        'Set up support for departments as they adopt SharePoint and Power Automate: site structure, permissions, guidance and help building flows, so each team can run its own processes safely.',
        'Moving departmental file shares to SharePoint: analysed the IT share (66,000+ files over five years old), agreed a 12-folder structure with the department and verified access before cutover.',
        'Manage Conditional Access policies and shape the mobile device plan with the security lead: MDM for corporate devices, MAM for personal ones.',
        'Run Copilot governance: a usage review found patient-identifiable data in one clinical group’s prompts, so I limited Copilot for that group and am leading the policy on AI use with clinical notes.',
        'Run Purview searches for data subject access requests, assess how sensitive data shared in Teams is protected, and lead the vendor evaluation for redaction tools.',
        'Build Power Automate and SharePoint List solutions, including a pharmacy approval process for new drug requests and the hospital Gift Register.',
      ],
    },
    {
      employer: 'Cricket Ireland',
      place: 'Malahide',
      from: 'May 2023',
      to: 'Mar 2026',
      startYear: 2023.33,
      endYear: 2026.17,
      roles: [
        { title: 'IT Manager', dates: 'Apr 2024 – Mar 2026' },
        { title: 'IT Systems Administrator', dates: 'May 2023 – Apr 2024' },
      ],
      points: [
        'Ran IT jointly with an external IT provider, owning strategy, standards, risk and escalation for devices, identity, collaboration and connectivity.',
        'Guided and mentored IT contacts in each provincial union (indirect reports), setting shared standards for devices, accounts and match-day technology.',
        'Enrolled Windows devices through Autopilot into Intune, with apps self-served through Company Portal; designed the compliance model (BitLocker, OS baselines, corporate Android, personal iPhones) tied to Conditional Access.',
        'Enforced MFA for all staff, players and officials; took DMARC to full enforcement, tightened enterprise app permissions, and introduced mailbox access reviews and proactive alerts.',
        'Moved file services from AWS-hosted Red Hat to SharePoint and OneDrive with a new structure and permissions model, and supported staff through the change.',
        'Analysed support demand (email about 34%, access about 25%) and reduced repeat tickets through role-based access and automated joiner/mover/leaver steps.',
        'Standardised scoring laptop builds and match-day kit (offline-ready, checked before every match) for live scoring and streaming at international fixtures.',
        'Built Power Automate flows for player registration and match officials’ reports, with runbooks and manual fallbacks; set up Power BI and DOMO reporting for leadership.',
        'Led the clean-up and migration of 5,000+ membership records to a new platform, and managed vendors including the IT provider, Microsoft, Vodafone, NV Play and Sport80.',
      ],
    },
    {
      employer: 'Liffey Partnership',
      place: 'Dublin',
      from: 'Mar 2017',
      to: 'Apr 2023',
      startYear: 2017.17,
      endYear: 2023.25,
      roles: [
        { title: 'ICT Manager / Community Development Coordinator', dates: 'Mar 2020 – Apr 2023' },
        { title: 'Community Development Coordinator', dates: 'Mar 2017 – Mar 2020' },
      ],
      points: [
        'Line-managed a team of four; as a member of the senior management team, shaped organisation-wide priorities, policy and ways of working beyond ICT.',
        'Led ICT across five sites and 50+ staff: help desk delivery, device procurement and deployment, supplier management and reporting to senior management.',
        'Moved the organisation to SharePoint and OneDrive and retired its on-premises Windows Server 2012 environment.',
        'Specified, tendered for and delivered VoIP across five locations, replacing legacy phone systems; moved 50+ staff to secure remote working within weeks of the start of COVID-19.',
      ],
    },
  ],
  // Years come from the verified employment ledger; the CV itself lists these without dates.
  earlier: [
    { title: 'Project Officer', employer: 'Inclusion Scotland', note: 'research on technology accessibility in health and social care', startYear: 2015.75, endYear: 2016.75 },
    { title: 'Senior Manager', employer: 'Humanist Society Scotland', note: 'CiviCRM and Google Workspace rollouts', startYear: 2013.9, endYear: 2015.5 },
    { title: 'Head', employer: 'ICAS Foundation', note: 'set up from scratch', startYear: 2012.6, endYear: 2013.9 },
    { title: 'Community Development Officer', employer: 'Age Scotland', note: '', startYear: 2002.85, endYear: 2012.6 },
    { title: 'Business Continuity Analyst', employer: 'Bank of Scotland', note: '', startYear: 1999.1, endYear: 2003.8 },
  ],
  education: 'BA (Hons), The Open University',
  personalProject: 'Designed and run a personal knowledge and task platform that brings together email, calendar and messaging, with AI-written, source-cited summaries (Node.js, SQLite, Google and Microsoft integrations).',
});

function cvAsText(cv = DOUGLAS_CV) {
  const lines = [
    `# ${cv.name}`,
    `${cv.title}, ${cv.employer}. ${cv.location}. ${cv.citizenship}.`,
    '',
    '## Profile',
    [...cv.profile, cv.promise].join(' '),
    '',
    '## Core skills',
    ...cv.skills.map(s => `- ${s.area}: ${s.items.join(', ')}`),
    '',
    '## Experience',
  ];
  for (const job of cv.experience) {
    lines.push(`### ${job.employer}, ${job.place} (${job.from} – ${job.to || 'present'})`);
    lines.push(job.roles.map(r => `${r.title} (${r.dates})`).join('; '));
    lines.push(...job.points.map(p => `- ${p}`), '');
  }
  lines.push('### Earlier career, Scotland');
  lines.push(...cv.earlier.map(e => `- ${e.title}, ${e.employer}${e.note ? ` (${e.note})` : ''}`));
  lines.push('', '## Education', cv.education, '', '## Personal project', cv.personalProject);
  return lines.join('\n');
}

module.exports = { DOUGLAS_CV, cvAsText };
