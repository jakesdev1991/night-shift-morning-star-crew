/**
 * SonarQube Cloud quality-gate check. The token comes from the environment
 * (SONAR_TOKEN) and is never logged. Wired to the real API once the project
 * is bound in SonarQube Cloud (day-one setup).
 */
export async function sonarGatePassed(
  projectKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const token = env.SONAR_TOKEN;
  if (!token) throw new Error("SONAR_TOKEN not set");
  const url = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Basic ${Buffer.from(`${token}:`).toString("base64")}` },
  });
  if (!res.ok) throw new Error(`SonarQube API error: ${res.status}`);
  const body = (await res.json()) as { projectStatus?: { status?: string } };
  return body.projectStatus?.status === "OK";
}
