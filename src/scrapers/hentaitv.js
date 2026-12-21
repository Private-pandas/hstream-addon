const axios = require('axios');
const logger = require('../utils/logger');
const slugRegistry = require('../cache/slugRegistry');

/**
 * HentaiTV scraper for the current Next.js-based site.
 *
 * The old implementation depended on the site's retired WordPress REST API.
 * The current public catalogue/search API returns episode records directly:
 *   GET /api/browse?page=N
 *   GET /api/search?q=QUERY
 *
 * Playback records contain an nhplayer embed URL. That URL is an external
 * player page, not a direct media URL, so it is returned as externalUrl rather
 * than being misrepresented as a playable MP4/HLS stream. This scraper does
 * not attempt to circumvent nhplayer's access or anti-bot controls.
 */
class HentaiTVScraper {
  constructor() {
    this.baseUrl = 'https://hentai.tv';
    this.apiUrl = `${this.baseUrl}/api`;
    this.name = 'HentaiTV';
    this.prefix = 'htv-';

    this.client = axios.create({
      baseURL: this.baseUrl,
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });

    // Keep a short-lived in-process lookup so getStreams can use the exact
    // embedUrl returned by browse/search/metadata without guessing slugs.
    this.videoCache = new Map();
  }

  absoluteUrl(path) {
    if (!path || typeof path !== 'string') return null;
    try {
      return new URL(path, this.baseUrl).href;
    } catch (_) {
      return null;
    }
  }

  cleanText(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  parseEpisodeNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  parseVideoList(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.videos)) return data.videos;
    if (Array.isArray(data?.results)) return data.results;
    return [];
  }

  rememberVideos(videos) {
    for (const video of videos || []) {
      if (!video || !video.slug) continue;
      this.videoCache.set(video.slug, video);
      const titleSlug = video.titleSlug || video.titleId;
      const ep = this.parseEpisodeNumber(video.ep);
      if (titleSlug && ep !== null) {
        try {
          slugRegistry.set('htv', titleSlug, ep, video.slug);
        } catch (error) {
          logger.debug(`[HentaiTV] Could not cache slug ${video.slug}: ${error.message}`);
        }
      }
    }
  }

  getPoster(video) {
    return this.absoluteUrl(
      video?.cover || video?.featureImage || video?.thumb || video?.backdrop
    );
  }

  getSeriesKey(video) {
    return this.cleanText(video?.titleSlug) || this.cleanText(video?.titleId);
  }

  getSeriesName(video) {
    return this.cleanText(video?.title) || this.getSeriesKey(video).replace(/-/g, ' ');
  }

  truncate(value, max = 350) {
    const text = this.cleanText(value);
    if (text.length <= max) return text;
    const shortened = text.slice(0, max);
    const boundary = shortened.lastIndexOf(' ');
    return `${(boundary > max * 0.6 ? shortened.slice(0, boundary) : shortened).trim()}...`;
  }

  /** Group episode records into the series objects expected by the addon. */
  groupVideos(videos) {
    this.rememberVideos(videos);
    const groups = new Map();

    for (const video of videos) {
      const key = this.getSeriesKey(video);
      if (!key || !video.slug) continue;

      const episodeNumber = this.parseEpisodeNumber(video.ep);
      let series = groups.get(key);
      if (!series) {
        series = {
          id: `${this.prefix}${key}`,
          type: 'series',
          name: this.getSeriesName(video),
          poster: this.getPoster(video),
          background: this.absoluteUrl(video.backdrop || video.cover),
          description: this.truncate(video.description),
          genres: [],
          studio: this.cleanText(video.brand) || null,
          year: video.year || null,
          releaseInfo: video.year ? String(video.year) : undefined,
          lastUpdated: video.releasedAt || null,
          viewCount: Number(video.views) || 0,
          rating: video.rating ?? null,
          ratingType: 'views',
          episodeCount: 0,
          latestEpisode: episodeNumber || 0,
          knownEpisodes: []
        };
        groups.set(key, series);
      }

      series.episodeCount += 1;
      if (episodeNumber !== null) {
        series.latestEpisode = Math.max(series.latestEpisode, episodeNumber);
        series.knownEpisodes.push({ number: episodeNumber, slug: video.slug });
      }
      series.viewCount = Math.max(series.viewCount, Number(video.views) || 0);
      if (video.releasedAt && (!series.lastUpdated || video.releasedAt > series.lastUpdated)) {
        series.lastUpdated = video.releasedAt;
      }
      if (!series.poster) series.poster = this.getPoster(video);
      if (!series.background) series.background = this.absoluteUrl(video.backdrop || video.cover);
      if (!series.description && video.description) series.description = this.truncate(video.description);
      if (!series.studio && video.brand) series.studio = video.brand;
      if (!series.year && video.year) {
        series.year = video.year;
        series.releaseInfo = String(video.year);
      }
      for (const tag of video.tags || []) {
        if (typeof tag === 'string' && tag.trim() && !series.genres.some(g => g.toLowerCase() === tag.toLowerCase())) {
          series.genres.push(tag.trim());
        }
      }
    }

    return Array.from(groups.values()).map(series => {
      series.knownEpisodes.sort((a, b) => a.number - b.number);
      delete series.knownEpisodes;
      if (!series.genres.length) series.genres = ['Hentai', 'Anime'];
      if (!series.description) series.description = `${series.name} on HentaiTV.`;
      return series;
    });
  }

  async fetchBrowsePage(page = 1) {
    const pageNumber = Math.max(1, parseInt(page, 10) || 1);
    const response = await this.client.get('/api/browse', {
      params: { page: pageNumber }
    });
    const videos = this.parseVideoList(response.data);
    this.rememberVideos(videos);
    return {
      videos,
      total: Number(response.data?.total) || 0,
      pages: Number(response.data?.pages) || 0
    };
  }

  async fetchSearchVideos(query) {
    const q = this.cleanText(query);
    if (!q) return [];
    const response = await this.client.get('/api/search', { params: { q } });
    const videos = this.parseVideoList(response.data);
    this.rememberVideos(videos);
    return videos;
  }

  /**
   * Main catalogue. The API currently returns 28 episode records per page;
   * this method groups the records on that page into series.
   */
  async getCatalog(page = 1, genre = null, sortBy = 'popular') {
    try {
      logger.info(`[HentaiTV] Fetching catalogue page ${page} from /api/browse`);
      const { videos } = await this.fetchBrowsePage(page);
      let series = this.groupVideos(videos);

      if (genre) {
        const wanted = String(genre).toLowerCase().replace(/-/g, ' ');
        series = series.filter(item => (item.genres || []).some(tag => tag.toLowerCase().replace(/-/g, ' ').includes(wanted)));
      }

      // The current API's default ordering is used. Do not claim to support
      // sort modes until the site's accepted sort parameters are verified.
      logger.info(`[HentaiTV] Catalogue page ${page}: ${series.length} series from ${videos.length} videos`);
      return series;
    } catch (error) {
      logger.error(`[HentaiTV] Catalog error: ${error.response?.status || ''} ${error.message}`);
      return [];
    }
  }

  async getCatalogFromSearchPage(page = 1) {
    return this.getCatalog(page, null, 'popular');
  }

  async getCatalogByGenre(genre, page = 1) {
    return this.getCatalog(page, genre);
  }

  async getCatalogByYear(_year, _page = 1) {
    // The public browse API's year-filter parameters have not been confirmed.
    return null;
  }

  async getCatalogByStudio(studio, page = 1) {
    try {
      const wanted = this.cleanText(studio).toLowerCase();
      const { videos } = await this.fetchBrowsePage(page);
      return this.groupVideos(videos).filter(item => (item.studio || '').toLowerCase().includes(wanted));
    } catch (error) {
      logger.error(`[HentaiTV] Studio catalog error: ${error.message}`);
      return [];
    }
  }

  async search(query) {
    try {
      logger.info(`[HentaiTV] Searching current API for: "${query}"`);
      const videos = await this.fetchSearchVideos(query);
      const results = this.groupVideos(videos);
      logger.info(`[HentaiTV] Search found ${results.length} series from ${videos.length} videos`);
      return results;
    } catch (error) {
      logger.error(`[HentaiTV] Search error: ${error.response?.status || ''} ${error.message}`);
      return [];
    }
  }

  async findSeriesVideos(seriesSlug) {
    const normalized = this.cleanText(seriesSlug).replace(/^htv-/, '');
    if (!normalized) return [];

    // Search accepts free text. Filter by titleSlug so a partial text match
    // cannot accidentally mix episodes from similarly named series.
    let videos = await this.fetchSearchVideos(normalized);
    let matches = videos.filter(video => video.titleSlug === normalized);

    if (!matches.length) {
      const readable = normalized.replace(/-/g, ' ');
      videos = await this.fetchSearchVideos(readable);
      matches = videos.filter(video => video.titleSlug === normalized);
    }

    // A search response can be incomplete. Retain exact matches only; do not
    // invent episode slugs or pretend that one search result is a full list.
    return matches.sort((a, b) => (Number(a.ep) || 0) - (Number(b.ep) || 0));
  }

  async getMetadata(seriesId) {
    try {
      const seriesSlug = this.cleanText(seriesId).replace(/^htv-/, '');
      logger.info(`[HentaiTV] Fetching metadata for series ${seriesSlug}`);
      const videos = await this.findSeriesVideos(seriesSlug);
      if (!videos.length) {
        logger.warn(`[HentaiTV] No matching episode records returned for ${seriesSlug}`);
        return null;
      }

      this.rememberVideos(videos);
      const first = videos[0];
      const seriesName = this.getSeriesName(first);
      const episodes = videos.map(video => {
        const number = this.parseEpisodeNumber(video.ep) ?? 1;
        const released = video.releasedAt && !Number.isNaN(Date.parse(video.releasedAt))
          ? new Date(video.releasedAt).toISOString()
          : undefined;
        return {
          id: `${this.prefix}${video.slug}`,
          slug: video.slug,
          number,
          title: `Episode ${number}`,
          poster: this.getPoster(video),
          released,
          // Preserve exact source identifiers for downstream stream lookup.
          sourceId: video.id,
          embedUrl: video.embedUrl || null
        };
      });

      const tags = [];
      for (const video of videos) {
        for (const tag of video.tags || []) {
          if (typeof tag === 'string' && !tags.some(existing => existing.toLowerCase() === tag.toLowerCase())) tags.push(tag);
        }
      }
      const latest = videos.reduce((value, video) => {
        if (!video.releasedAt) return value;
        return !value || video.releasedAt > value ? video.releasedAt : value;
      }, null);

      return {
        id: seriesId,
        type: 'series',
        name: seriesName,
        poster: this.getPoster(first),
        background: this.absoluteUrl(first.backdrop || first.cover),
        description: first.description || `${seriesName} on HentaiTV.`,
        genres: tags.length ? tags : ['Hentai', 'Anime'],
        studio: first.brand || null,
        year: first.year || null,
        releaseInfo: first.year ? String(first.year) : `${episodes.length} Episodes`,
        lastUpdated: latest || undefined,
        episodes
      };
    } catch (error) {
      logger.error(`[HentaiTV] Metadata error: ${error.response?.status || ''} ${error.message}`);
      return null;
    }
  }

  async findRealSlug(seriesSlug, episodeNum) {
    const cleanSlug = this.cleanText(seriesSlug).replace(/^htv-/, '').replace(/-episode-\d+$/i, '');
    try {
      const cached = slugRegistry.get('htv', cleanSlug, episodeNum);
      if (cached) return cached;
    } catch (_) {}

    const videos = await this.findSeriesVideos(cleanSlug);
    const match = videos.find(video => Number(video.ep) === Number(episodeNum));
    return match?.slug || null;
  }

  async getStreams(episodeId) {
    try {
      let slug = this.cleanText(episodeId).replace(/^htv-/, '');
      if (!slug) return [];

      let video = this.videoCache.get(slug);
      if (!video) {
        // Look up the exact episode slug through the public search endpoint.
        const results = await this.fetchSearchVideos(slug);
        video = results.find(item => item.slug === slug) || null;
      }

      if (!video) {
        const match = slug.match(/-episode-(\d+)$/i);
        if (match) {
          const seriesSlug = slug.slice(0, match.index);
          const realSlug = await this.findRealSlug(seriesSlug, Number(match[1]));
          if (realSlug) {
            slug = realSlug;
            video = this.videoCache.get(slug) || null;
          }
        }
      }

      if (!video) {
        logger.warn(`[HentaiTV] No API episode record found for ${slug}`);
        return [];
      }

      const embedUrl = this.absoluteUrl(video.embedUrl);
      if (!embedUrl || !/^https:\/\/nhplayer\.com\//i.test(embedUrl)) {
        logger.warn(`[HentaiTV] Missing or unexpected player URL for ${slug}`);
        return [];
      }

      // nhplayer's URL is a web player, not a media manifest. Expose it as an
      // external link instead of returning a broken fake .mp4 URL.
      logger.info(`[HentaiTV] Found nhplayer page for ${slug}; returning external player link`);
      return [{
        externalUrl: embedUrl,
        title: 'Open HentaiTV Player',
        name: this.name
      }];
    } catch (error) {
      logger.error(`[HentaiTV] Stream lookup error: ${error.response?.status || ''} ${error.message}`);
      return [];
    }
  }
}

module.exports = new HentaiTVScraper();
