import React, { useState, useEffect, useRef } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import SelectInput from 'ink-select-input';
import Spinner from 'ink-spinner';
import * as api from '../../lib/api.js';
import { cronExecutionInkColor, skippedRunReason } from '../../lib/cronStatus.js';
import { sanitizeTerminalText, truncateText } from '../../lib/shadow.js';

interface CronViewProps {
  cronJobs: api.CronJob[];
  subView: string | null;
  onNavigate: (view: string | null) => void;
  onRefresh: () => void;
}

const COMMON_SCHEDULES = [
  { label: 'Every minute (* * * * *)', value: '* * * * *' },
  { label: 'Every 5 minutes (*/5 * * * *)', value: '*/5 * * * *' },
  { label: 'Every 15 minutes (*/15 * * * *)', value: '*/15 * * * *' },
  { label: 'Every hour (0 * * * *)', value: '0 * * * *' },
  { label: 'Every 6 hours (0 */6 * * *)', value: '0 */6 * * *' },
  { label: 'Daily at midnight (0 0 * * *)', value: '0 0 * * *' },
  { label: 'Weekly on Sunday (0 0 * * 0)', value: '0 0 * * 0' },
];

const HTTP_METHODS = [
  { label: 'POST', value: 'POST' },
  { label: 'GET', value: 'GET' },
  { label: 'PUT', value: 'PUT' },
  { label: 'PATCH', value: 'PATCH' },
  { label: 'DELETE', value: 'DELETE' },
];

// Parse date string from API (stored as UTC without Z suffix) to Date object
function parseUTCDate(dateStr: string | null | undefined): Date | null {
  if (!dateStr) return null;
  // API stores dates as "YYYY-MM-DD HH:MM:SS" in UTC
  // Add Z suffix to parse as UTC, or handle ISO format
  const normalized = dateStr.includes('T') ? dateStr : dateStr.replace(' ', 'T') + 'Z';
  return new Date(normalized);
}

function formatLocalDateTime(dateStr: string | null | undefined): string {
  const date = parseUTCDate(dateStr);
  if (!date) return '-';
  return date.toLocaleString();
}

// A 2-digit hour, so the time is as wide at 9:59 as at 10:00 (a 12-hour locale drops the zero) and
// the Recent Executions columns after it stay in place.
function formatLocalTime(dateStr: string | null | undefined): string {
  const date = parseUTCDate(dateStr);
  if (!date) return '-';
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatRelativeTime(dateStr: string | null | undefined): string {
  const date = parseUTCDate(dateStr);
  if (!date) return '-';
  const now = new Date();
  const diffMs = date.getTime() - now.getTime();
  const diffMinutes = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));

  if (diffMs < 0) {
    const absDiffMinutes = Math.abs(diffMinutes);
    const absDiffHours = Math.abs(diffHours);
    if (absDiffMinutes < 1) return 'just now';
    if (absDiffMinutes < 60) return `${absDiffMinutes}m ago`;
    if (absDiffHours < 24) return `${absDiffHours}h ago`;
    return `${Math.abs(Math.floor(diffMs / (1000 * 60 * 60 * 24)))}d ago`;
  } else {
    if (diffMinutes < 1) return 'in <1m';
    if (diffMinutes < 60) return `in ${diffMinutes}m`;
    if (diffHours < 24) return `in ${diffHours}h`;
    return `in ${Math.floor(diffMs / (1000 * 60 * 60 * 24))}d`;
  }
}

function describeCronExpression(expr?: string): string {
  if (!expr) return '-';
  if (expr === '* * * * *') return 'Every minute';
  if (expr === '0 * * * *') return 'Every hour';
  if (expr === '0 0 * * *') return 'Daily';
  if (expr === '0 0 * * 0') return 'Weekly';
  if (expr === '0 0 1 * *') return 'Monthly';
  if (expr.startsWith('*/')) return `Every ${expr.split(' ')[0].slice(2)}min`;
  return expr;
}

function CronList({ jobs, onSelect, onCreate }: {
  jobs: api.CronJob[];
  onSelect: (id: string) => void;
  onCreate: () => void;
}) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const activeJobs = jobs.filter(j => j.isActive);
  const inactiveJobs = jobs.filter(j => !j.isActive);

  const items = [
    { id: 'create', name: '+ Create New Cron Job', isAction: true },
    ...activeJobs,
    ...inactiveJobs,
  ];

  useInput((input, key) => {
    // Vim-style navigation (j/k) and arrow keys
    if (key.upArrow || input === 'k') {
      setSelectedIndex(prev => Math.max(0, prev - 1));
    }
    if (key.downArrow || input === 'j') {
      setSelectedIndex(prev => Math.min(items.length - 1, prev + 1));
    }
    // Create new with 'n'
    if (input === 'n') {
      onCreate();
    }
    if (key.return) {
      const item = items[selectedIndex];
      if (item.id === 'create') {
        onCreate();
      } else {
        onSelect(item.id);
      }
    }
  });

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text bold>Cron Jobs</Text>
        <Text dimColor> - {activeJobs.length} active, {inactiveJobs.length} inactive | j/k: navigate | n: new</Text>
      </Box>

      <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1} paddingY={1}>
        {/* Column headers */}
        <Box borderBottom marginBottom={0}>
          <Box width={2}><Text> </Text></Box>
          <Box width={26}><Text bold dimColor>Name</Text></Box>
          <Box width={16}><Text bold dimColor>Schedule</Text></Box>
          <Box width={10}><Text bold dimColor>Status</Text></Box>
          <Box width={14}><Text bold dimColor>Next Run</Text></Box>
        </Box>

        {jobs.length === 0 && (
          <Box paddingY={1}>
            <Text dimColor>No cron jobs yet. Press </Text>
            <Text color="green">n</Text>
            <Text dimColor> to schedule your first job.</Text>
          </Box>
        )}

        {items.map((item, index) => {
          const isSelected = index === selectedIndex;
          const isAction = 'isAction' in item;

          return (
            <Box key={item.id} marginY={0}>
              <Box width={2}>
                <Text color={isSelected ? 'cyan' : undefined} bold={isSelected}>
                  {isSelected ? '▶' : ' '}
                </Text>
              </Box>
              {isAction ? (
                <Text color="green">{item.name}</Text>
              ) : (
                <>
                  <Box width={26}>
                    <Text color={item.isActive ? (isSelected ? 'cyan' : undefined) : 'gray'} bold={isSelected}>
                      {String(item.name || '').slice(0, 24)}{String(item.name || '').length > 24 ? '…' : ''}
                    </Text>
                  </Box>
                  <Box width={16}>
                    <Text dimColor>{describeCronExpression(item.cronExpression)}</Text>
                  </Box>
                  <Box width={10}>
                    <Text color={item.isActive ? 'green' : 'gray'}>
                      {item.isActive ? 'active' : 'inactive'}
                    </Text>
                  </Box>
                  <Box width={14}>
                    <Text dimColor>{formatRelativeTime(item.nextRunAt)}</Text>
                  </Box>
                </>
              )}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

function CronDetail({ jobId, jobs, onBack, onRefresh }: {
  jobId: string;
  jobs: api.CronJob[];
  onBack: () => void;
  onRefresh: () => void;
}) {
  const job = jobs.find(j => j.id === jobId);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [executions, setExecutions] = useState<api.CronExecution[]>([]);
  const [loadingExecs, setLoadingExecs] = useState(true);
  const [localIsActive, setLocalIsActive] = useState<boolean | null>(null);
  const [localUseStaticIp, setLocalUseStaticIp] = useState<boolean | null>(null);
  const busy = useRef(false);

  const isActive = localIsActive !== null ? localIsActive : job?.isActive;
  const useStaticIp = localUseStaticIp !== null ? localUseStaticIp : !!job?.useStaticIp;

  useEffect(() => {
    const fetchExecutions = async () => {
      if (!jobId) return;
      const result = await api.getCronExecutions(jobId, 5);
      if (result.data?.executions) {
        setExecutions(result.data.executions);
      }
      setLoadingExecs(false);
    };
    fetchExecutions();
  }, [jobId]);

  useInput(async (input, key) => {
    if (busy.current) return;

    if (key.escape || input === 'b') {
      if (confirmDelete) {
        setConfirmDelete(false);
      } else {
        onBack();
      }
    }
    if (input === 'd' && !confirmDelete) {
      setConfirmDelete(true);
    }
    if (input === 't' && !confirmDelete) {
      busy.current = true;
      setTriggering(true);
      setMessage(null);
      try {
        const result = await api.triggerCronJob(jobId);
        if (result.error) {
          setMessage(`Error: ${result.error}`);
        } else {
          setMessage('Job triggered successfully!');
          const execResult = await api.getCronExecutions(jobId, 5);
          if (execResult.data?.executions) {
            setExecutions(execResult.data.executions);
          }
        }
      } catch {
        setMessage('Failed to trigger job');
      }
      setTriggering(false);
      setTimeout(() => { busy.current = false; }, 300);
    }
    if (input === 'e' && !confirmDelete && job) {
      busy.current = true;
      setToggling(true);
      const newActiveState = !isActive;
      try {
        const result = await api.updateCronJob(jobId, { isActive: newActiveState });
        if (result.error) {
          setMessage(`Error: ${result.error}`);
        } else {
          setLocalIsActive(newActiveState);
          setMessage(newActiveState ? 'Cron job enabled' : 'Cron job disabled');
          onRefresh();
        }
      } catch {
        setMessage('Failed to update job');
      }
      setToggling(false);
      setTimeout(() => { busy.current = false; }, 300);
    }
    if (input === 's' && !confirmDelete && job) {
      busy.current = true;
      setToggling(true);
      const newStaticIpState = !useStaticIp;
      try {
        const result = await api.updateCronJob(jobId, { useStaticIp: newStaticIpState });
        if (result.error) {
          setMessage(`Error: ${result.error}`);
        } else {
          setLocalUseStaticIp(newStaticIpState);
          setMessage(newStaticIpState ? 'Static IP enabled' : 'Static IP disabled');
          onRefresh();
        }
      } catch {
        setMessage('Failed to update job');
      }
      setToggling(false);
      setTimeout(() => { busy.current = false; }, 300);
    }
    if (input === 'y' && confirmDelete) {
      busy.current = true;
      setDeleting(true);
      try {
        const result = await api.deleteCronJob(jobId);
        if (result.error) {
          setMessage(`Error: ${result.error}`);
          setConfirmDelete(false);
          setTimeout(() => { busy.current = false; }, 300);
        } else {
          setMessage('Cron job deleted successfully');
          setTimeout(() => { onRefresh(); onBack(); }, 1500);
        }
      } catch {
        setMessage('Failed to delete');
        setConfirmDelete(false);
        setTimeout(() => { busy.current = false; }, 300);
      }
      setDeleting(false);
    }
    if (input === 'n' && confirmDelete) {
      setConfirmDelete(false);
    }
  });

  if (!job) {
    return (
      <Box flexDirection="column">
        <Text color="red">Cron job not found: {jobId}</Text>
        <Text dimColor>Press Esc to go back</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text bold>Cron Job Details</Text>
        <Text dimColor> - Esc: back | t: trigger | e: enable/disable | s: static IP | d: delete</Text>
      </Box>

      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={2} paddingY={1}>
        <Box>
          <Box width={16}><Text dimColor>ID:</Text></Box>
          <Text>{job.id}</Text>
        </Box>
        <Box>
          <Box width={16}><Text dimColor>Name:</Text></Box>
          <Text bold>{job.name}</Text>
        </Box>
        {job.description && (
          <Box>
            <Box width={16}><Text dimColor>Description:</Text></Box>
            <Text>{job.description}</Text>
          </Box>
        )}
        <Box>
          <Box width={16}><Text dimColor>Schedule:</Text></Box>
          <Text>{job.cronExpression}</Text>
          <Text dimColor> ({describeCronExpression(job.cronExpression)})</Text>
        </Box>
        <Box>
          <Box width={16}><Text dimColor>Timezone:</Text></Box>
          <Text>{job.timezone}</Text>
        </Box>
        <Box>
          <Box width={16}><Text dimColor>Status:</Text></Box>
          <Text color={isActive ? 'green' : 'red'}>
            {isActive ? 'Active' : 'Inactive'}
          </Text>
        </Box>
        <Box marginTop={1}>
          <Box width={16}><Text dimColor>URL:</Text></Box>
          <Text color="blue">{job.method} </Text>
          <Text>{job.url}</Text>
        </Box>
        <Box>
          <Box width={16}><Text dimColor>Timeout:</Text></Box>
          <Text>{job.timeoutMs}ms</Text>
        </Box>
        <Box>
          <Box width={16}><Text dimColor>Static IP:</Text></Box>
          <Text color={useStaticIp ? 'green' : undefined} dimColor={!useStaticIp}>
            {useStaticIp ? 'Enabled' : 'Disabled'}
          </Text>
        </Box>
        {job.headers && (
          <Box>
            <Box width={16}><Text dimColor>Headers:</Text></Box>
            <Text dimColor>{job.headers}</Text>
          </Box>
        )}
        {job.payload && (
          <Box>
            <Box width={16}><Text dimColor>Payload:</Text></Box>
            <Text dimColor>{job.payload.slice(0, 50)}{job.payload.length > 50 ? '…' : ''}</Text>
          </Box>
        )}
        <Box marginTop={1}>
          <Box width={16}><Text dimColor>Next run:</Text></Box>
          <Text color="cyan">{formatRelativeTime(job.nextRunAt)}</Text>
          {job.nextRunAt && <Text dimColor> ({formatLocalDateTime(job.nextRunAt)})</Text>}
        </Box>
        <Box>
          <Box width={16}><Text dimColor>Last run:</Text></Box>
          <Text>{formatRelativeTime(job.lastRunAt)}</Text>
        </Box>

        {/* Recent Executions */}
        <Box marginTop={1} flexDirection="column">
          <Text bold dimColor>Recent Executions:</Text>
          {loadingExecs ? (
            <Box>
              <Text color="green"><Spinner type="dots" /></Text>
              <Text> Loading...</Text>
            </Box>
          ) : executions.length === 0 ? (
            <Text dimColor>No executions yet</Text>
          ) : (
            executions.slice(0, 5).map(exec => (
              <Box key={exec.id}>
                <Text dimColor>{formatLocalTime(exec.startedAt)} </Text>
                <Text color={cronExecutionInkColor(exec.status)}>
                  {/* A status newer than this CLI is cut to the column, as in `cron follow`. */}
                  {truncateText(sanitizeTerminalText(exec.status) || 'unknown', 7).padEnd(7)}
                </Text>
                {exec.status === 'skipped' ? (
                  // Refused at the monthly event quota: not sent, so no HTTP status or latency.
                  <Text dimColor wrap="truncate-end"> not sent: {skippedRunReason(exec)}</Text>
                ) : (
                  <>
                    {/* Padded to a 3-digit code, so the latency lines up with or without a response. */}
                    <Text dimColor> HTTP {String(exec.responseStatus || '-').padEnd(3)} </Text>
                    <Text dimColor>{exec.latencyMs ? `${exec.latencyMs}ms` : ''}</Text>
                  </>
                )}
              </Box>
            ))
          )}
        </Box>

        {confirmDelete && (
          <Box marginTop={1} flexDirection="column">
            <Text color="red" bold>Delete this cron job?</Text>
            <Text>Press 'y' to confirm, 'n' or Esc to cancel</Text>
          </Box>
        )}

        {(deleting || triggering || toggling) && (
          <Box marginTop={1}>
            <Text color="yellow">{deleting ? 'Deleting...' : triggering ? 'Triggering...' : 'Updating...'}</Text>
          </Box>
        )}

        {message && (
          <Box marginTop={1}>
            <Text color={message.startsWith('Error') || message.startsWith('Failed') ? 'red' : 'green'}>
              {message}
            </Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}

function CreateCron({ onBack, onCreated }: {
  onBack: () => void;
  onCreated: () => void;
}) {
  const [step, setStep] = useState<'name' | 'schedule' | 'url' | 'method' | 'staticIp' | 'creating' | 'done'>('name');
  const [name, setName] = useState('');
  const [schedule, setSchedule] = useState('');
  const [url, setUrl] = useState('');
  const [method, setMethod] = useState('POST');
  const [_useStaticIp, setUseStaticIp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdJob, setCreatedJob] = useState<api.CronJob | null>(null);

  useInput((input, key) => {
    if (key.escape && step !== 'creating') {
      onBack();
    }
  });

  const handleNameSubmit = () => {
    if (name.trim()) {
      setStep('schedule');
    }
  };

  const handleScheduleSelect = (item: { value: string }) => {
    setSchedule(item.value);
    setStep('url');
  };

  const handleUrlSubmit = () => {
    if (url.trim()) {
      try {
        new URL(url);
        setStep('method');
      } catch {
        setError('Invalid URL format');
      }
    }
  };

  const handleMethodSelect = (item: { value: string }) => {
    setMethod(item.value);
    setError(null);
    setStep('staticIp');
  };

  const handleStaticIpSelect = async (item: { value: string }) => {
    const wantStaticIp = item.value === 'yes';
    setUseStaticIp(wantStaticIp);
    setStep('creating');

    try {
      const result = await api.createCronJob({
        name,
        cronExpression: schedule,
        url,
        method,
        useStaticIp: wantStaticIp,
      });

      if (result.error) {
        setError(result.error);
        setStep('staticIp');
      } else {
        setCreatedJob(result.data?.cronJob || null);
        setStep('done');
        setTimeout(() => {
          onCreated();
          onBack();
        }, 1500);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create cron job');
      setStep('staticIp');
    }
  };

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text bold>Create New Cron Job</Text>
        <Text dimColor> - Press Esc to cancel</Text>
      </Box>

      <Box flexDirection="column" borderStyle="round" borderColor="green" paddingX={2} paddingY={1}>
        {step === 'name' && (
          <Box>
            <Text>Job name: </Text>
            <TextInput
              value={name}
              onChange={setName}
              onSubmit={handleNameSubmit}
              placeholder="My Cron Job"
            />
          </Box>
        )}

        {step === 'schedule' && (
          <Box flexDirection="column">
            <Box marginBottom={1}>
              <Text dimColor>Name: {name}</Text>
            </Box>
            <Text>Select schedule:</Text>
            <SelectInput
              items={COMMON_SCHEDULES}
              onSelect={handleScheduleSelect}
            />
          </Box>
        )}

        {step === 'url' && (
          <Box flexDirection="column">
            <Box marginBottom={1}>
              <Text dimColor>Name: {name}</Text>
            </Box>
            <Box marginBottom={1}>
              <Text dimColor>Schedule: {schedule}</Text>
            </Box>
            <Box>
              <Text>URL to call: </Text>
              <TextInput
                value={url}
                onChange={(val) => { setUrl(val); setError(null); }}
                onSubmit={handleUrlSubmit}
                placeholder="https://api.example.com/webhook"
              />
            </Box>
            {error && (
              <Box marginTop={1}>
                <Text color="red">{error}</Text>
              </Box>
            )}
          </Box>
        )}

        {step === 'method' && (
          <Box flexDirection="column">
            <Box marginBottom={1}>
              <Text dimColor>Name: {name}</Text>
            </Box>
            <Box marginBottom={1}>
              <Text dimColor>Schedule: {schedule}</Text>
            </Box>
            <Box marginBottom={1}>
              <Text dimColor>URL: {url}</Text>
            </Box>
            <Text>Select HTTP method:</Text>
            <SelectInput
              items={HTTP_METHODS}
              onSelect={handleMethodSelect}
            />
          </Box>
        )}

        {step === 'staticIp' && (
          <Box flexDirection="column">
            <Box marginBottom={1}>
              <Text dimColor>Name: {name}</Text>
            </Box>
            <Box marginBottom={1}>
              <Text dimColor>Schedule: {schedule}</Text>
            </Box>
            <Box marginBottom={1}>
              <Text dimColor>URL: {method} {url}</Text>
            </Box>
            <Text>Deliver from a static IP?</Text>
            <Text dimColor>Pro/Business plans — runs the job from a dedicated, allowlistable IP</Text>
            <SelectInput
              items={[{ label: 'No', value: 'no' }, { label: 'Yes', value: 'yes' }]}
              onSelect={handleStaticIpSelect}
            />
          </Box>
        )}

        {step === 'creating' && (
          <Box>
            <Text color="green"><Spinner type="dots" /></Text>
            <Text> Creating cron job...</Text>
          </Box>
        )}

        {step === 'done' && createdJob && (
          <Box flexDirection="column">
            <Text color="green">Cron job created successfully!</Text>
            <Box marginTop={1}>
              <Text dimColor>ID: </Text>
              <Text>{createdJob.id}</Text>
            </Box>
            <Box>
              <Text dimColor>Next run: </Text>
              <Text color="cyan">{formatRelativeTime(createdJob.nextRunAt)}</Text>
            </Box>
            <Box marginTop={1}>
              <Text dimColor>Returning to list...</Text>
            </Box>
          </Box>
        )}

        {error && step !== 'url' && (
          <Box marginTop={1}>
            <Text color="red">Error: {error}</Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}

export function CronView({ cronJobs, subView, onNavigate, onRefresh }: CronViewProps) {
  if (subView === 'create') {
    return (
      <CreateCron
        onBack={() => onNavigate(null)}
        onCreated={onRefresh}
      />
    );
  }

  if (subView && subView.startsWith('detail:')) {
    const jobId = subView.replace('detail:', '');
    return (
      <CronDetail
        jobId={jobId}
        jobs={cronJobs}
        onBack={() => onNavigate(null)}
        onRefresh={onRefresh}
      />
    );
  }

  return (
    <CronList
      jobs={cronJobs}
      onSelect={(id) => onNavigate(`detail:${id}`)}
      onCreate={() => onNavigate('create')}
    />
  );
}
