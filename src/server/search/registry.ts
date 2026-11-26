export interface RegisteredSource {
  alias: string;
  sourceId: string;
  url: string;
  title: string | null;
  retrievedAtUtc: string;
  query: string;
}

export interface CitationMatch {
  resolved: Array<{ alias: string; sourceId: string; url: string }>;
  unresolved: string[];
}

const CITATION_PATTERN = /\[(S\d+)\]/g;

/**
 * Server-owned per-turn evidence registry. Persistent source records get
 * stable aliases (S1, S2, ...) assigned in persistence order; the alias→source
 * mapping is persisted in answer metadata so citations survive reload.
 * Aliases establish identity only — never factual support.
 */
export class EvidenceRegistry {
  private readonly sources: RegisteredSource[] = [];

  register(input: { sourceId: string; url: string; title: string | null; retrievedAtUtc: string; query: string }): string {
    const alias = `S${this.sources.length + 1}`;
    this.sources.push({ alias, ...input });
    return alias;
  }

  list(): RegisteredSource[] {
    return [...this.sources];
  }

  /** Resolve [S#] markers in answer text against registered sources. */
  resolve(text: string): CitationMatch {
    const resolved = new Map<string, { alias: string; sourceId: string; url: string }>();
    const unresolved = new Set<string>();
    for (const match of text.matchAll(CITATION_PATTERN)) {
      const alias = match[1];
      if (alias === undefined) continue;
      const source = this.sources.find((candidate) => candidate.alias === alias);
      if (source === undefined) {
        unresolved.add(alias);
        continue;
      }
      resolved.set(alias, { alias, sourceId: source.sourceId, url: source.url });
    }
    return { resolved: [...resolved.values()], unresolved: [...unresolved] };
  }
}
