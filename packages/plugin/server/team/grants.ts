// The service an MCP server belongs to, as the user knows it (Slack, Atlassian), for what a permission question must name.

/** `slack`, `atlassian` (Jira and Confluence share one sign-in), else the server's own name. */
export function serviceOf(server: string): string {
  const name = server.toLowerCase();
  if (name.includes('slack')) return 'slack';
  if (/atlassian|jira|confluence/.test(name)) return 'atlassian';
  return name;
}

export const serviceName = (service: string): string => (service === 'slack' ? 'Slack' : service === 'atlassian' ? 'Atlassian' : service);
