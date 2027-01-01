/*
 * Mana Runelle 1.2 Portable HTTP/1.1 + SSE & OS Host Bridge (Pure C11)
 *
 * Links alongside runtime-stage4-portable.c, runtime-stage4-durable.c,
 * and runtime-stage4-synergy.c (never with runtime-stage4-agent-portable.c).
 *
 * Stage-4 ABI: all parameters and return values are int32_t (<= 8 params).
 * Zero warnings under: cc -std=c11 -O2 -Wall -Wextra -Werror
 */

#if defined(_WIN32)
#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <direct.h>
#include <io.h>
#include <psapi.h>
#include <sys/stat.h>
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
typedef SOCKET mana_sock_t;
#define MANA_INVALID_SOCK INVALID_SOCKET
#define mana_close_sock closesocket
#define mana_poll WSAPoll
#else
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
typedef int mana_sock_t;
#define MANA_INVALID_SOCK (-1)
#define mana_close_sock close
#define mana_poll poll
#endif

extern int32_t r4_alloc(int32_t bytes);
extern int32_t r4_free(int32_t h);
extern int32_t r4_len(int32_t h);
extern int32_t r4_get8(int32_t h, int32_t idx);
extern int32_t r4_set8(int32_t h, int32_t idx, int32_t v);

#define MANA_MAX_SOCKS 256

typedef struct {
  int used;
  mana_sock_t fd;
} ManaSockSlot;

static ManaSockSlot g_socks[MANA_MAX_SOCKS];
static volatile sig_atomic_t g_stop_flag = 0;
static int g_signals_installed = 0;

#if defined(_WIN32)
static int g_wsa_ready = 0;
static void mana_net_init(void) {
  if (!g_wsa_ready) {
    WSADATA wd;
    if (WSAStartup(MAKEWORD(2, 2), &wd) == 0) g_wsa_ready = 1;
  }
}
#else
static void mana_net_init(void) {}
#endif

static void mana_handle_stop_signal(int sig) {
  (void)sig;
  g_stop_flag = 1;
}

int32_t mana_install_signals(void) {
  if (!g_signals_installed) {
    g_stop_flag = 0;
#if defined(_WIN32)
    signal(SIGINT, mana_handle_stop_signal);
    signal(SIGTERM, mana_handle_stop_signal);
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = mana_handle_stop_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
#endif
    g_signals_installed = 1;
  }
  return 0;
}

int32_t mana_signal_should_stop(void) {
  return g_stop_flag ? 1 : 0;
}

int32_t mana_getpid(void) {
#if defined(_WIN32)
  return (int32_t)GetCurrentProcessId();
#else
  return (int32_t)getpid();
#endif
}

int32_t mana_rss_kb(void) {
#if defined(_WIN32)
  PROCESS_MEMORY_COUNTERS pmc;
  if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc))) {
    return (int32_t)(pmc.WorkingSetSize / 1024u);
  }
  return 0;
#elif defined(__linux__)
  FILE *f = fopen("/proc/self/statm", "r");
  if (!f) return 0;
  long total = 0, resident = 0;
  int ok = fscanf(f, "%ld %ld", &total, &resident);
  fclose(f);
  if (ok == 2 && resident > 0) {
    long page_kb = sysconf(_SC_PAGESIZE) / 1024;
    if (page_kb <= 0) page_kb = 4;
    long kb = resident * page_kb;
    return kb > 2147483647L ? 2147483647 : (int32_t)kb;
  }
  return 0;
#else
  return 0;
#endif
}

static char *mana_dup_cstr(int32_t h, int32_t *out_len) {
  int32_t n = (h > 0) ? r4_len(h) : 0;
  if (n < 0) n = 0;
  char *buf = (char *)malloc((size_t)n + 1u);
  if (!buf) return NULL;
  for (int32_t i = 0; i < n; i++) {
    buf[i] = (char)(r4_get8(h, i) & 0xFF);
  }
  buf[n] = '\0';
  if (out_len) *out_len = n;
  return buf;
}

static int32_t mana_new_bytes(const unsigned char *data, int32_t len) {
  if (len < 0) len = 0;
  int32_t h = r4_alloc(len);
  for (int32_t i = 0; i < len; i++) {
    r4_set8(h, i, (int32_t)data[i]);
  }
  return h;
}

static int mana_mkdir_one(const char *path) {
#if defined(_WIN32)
  if (_mkdir(path) == 0 || errno == EEXIST) return 0;
  return -1;
#else
  if (mkdir(path, 0755) == 0 || errno == EEXIST) return 0;
  return -1;
#endif
}

int32_t mana_mkdir_p(int32_t path_h) {
  int32_t n = 0;
  char *p = mana_dup_cstr(path_h, &n);
  if (!p || n == 0) {
    free(p);
    return -1;
  }
  for (int32_t i = 1; i < n; i++) {
    if (p[i] == '/' || p[i] == '\\') {
      char saved = p[i];
      p[i] = '\0';
      if (p[0] != '\0' && !(i == 2 && p[1] == ':')) {
        if (mana_mkdir_one(p) != 0) {
          free(p);
          return -1;
        }
      }
      p[i] = saved;
    }
  }
  int rc = mana_mkdir_one(p);
  free(p);
  return rc == 0 ? 0 : -1;
}

int32_t mana_file_append(int32_t path_h, int32_t data_h) {
  int32_t plen = 0, dlen = 0;
  char *path = mana_dup_cstr(path_h, &plen);
  char *data = mana_dup_cstr(data_h, &dlen);
  if (!path || !data || plen == 0) {
    free(path);
    free(data);
    return -1;
  }
  FILE *f = fopen(path, "ab");
  free(path);
  if (!f) {
    free(data);
    return -1;
  }
  size_t wrote = (dlen > 0) ? fwrite(data, 1u, (size_t)dlen, f) : 0u;
  int flushed = fflush(f);
  fclose(f);
  free(data);
  if (wrote != (size_t)dlen || flushed != 0) return -1;
  return 0;
}

int32_t mana_path_is_file(int32_t path_h) {
  int32_t n = 0;
  char *p = mana_dup_cstr(path_h, &n);
  if (!p || n == 0) { free(p); return 0; }
  struct stat st;
  int ok = (stat(p, &st) == 0) && ((st.st_mode & S_IFMT) == S_IFREG);
  free(p);
  return ok ? 1 : 0;
}

int32_t mana_path_is_dir(int32_t path_h) {
  int32_t n = 0;
  char *p = mana_dup_cstr(path_h, &n);
  if (!p || n == 0) { free(p); return 0; }
  struct stat st;
  int ok = (stat(p, &st) == 0) && ((st.st_mode & S_IFMT) == S_IFDIR);
  free(p);
  return ok ? 1 : 0;
}

int32_t mana_path_is_exec(int32_t path_h) {
  int32_t n = 0;
  char *p = mana_dup_cstr(path_h, &n);
  if (!p || n == 0) { free(p); return 0; }
#if defined(_WIN32)
  struct stat st;
  int ok = (stat(p, &st) == 0) && ((st.st_mode & S_IFMT) == S_IFREG);
#else
  struct stat st;
  int ok = (stat(p, &st) == 0) && ((st.st_mode & S_IFMT) == S_IFREG) && (access(p, X_OK) == 0);
#endif
  free(p);
  return ok ? 1 : 0;
}

int32_t mana_stdin_read_line(int32_t max_bytes) {
  if (max_bytes <= 0) max_bytes = 65536;
  if (max_bytes > 16 * 1024 * 1024) max_bytes = 16 * 1024 * 1024;
  size_t cap = 256u;
  size_t len = 0u;
  unsigned char *buf = (unsigned char *)malloc(cap);
  if (!buf) return -1;
  for (;;) {
    int ch = fgetc(stdin);
    if (ch == EOF) {
      if (len == 0u) {
        free(buf);
        return -1;
      }
      break;
    }
    if (ch == '\n') break;
    if ((int32_t)len >= max_bytes) {
      free(buf);
      return -2;
    }
    if (len + 1u >= cap) {
      cap *= 2u;
      if (cap > (size_t)max_bytes + 1u) cap = (size_t)max_bytes + 1u;
      unsigned char *nb = (unsigned char *)realloc(buf, cap);
      if (!nb) {
        free(buf);
        return -1;
      }
      buf = nb;
    }
    buf[len++] = (unsigned char)ch;
  }
  while (len > 0u && buf[len - 1u] == '\r') len--;
  int32_t out = mana_new_bytes(buf, (int32_t)len);
  free(buf);
  return out;
}

static int32_t mana_fd_write_all(int fd, int32_t data_h) {
  int32_t n = 0;
  char *buf = mana_dup_cstr(data_h, &n);
  if (!buf) return -1;
  int32_t off = 0;
  while (off < n) {
#if defined(_WIN32)
    int w = _write(fd, buf + off, (unsigned int)(n - off));
#else
    ssize_t w = write(fd, buf + off, (size_t)(n - off));
#endif
    if (w < 0) {
#if !defined(_WIN32)
      if (errno == EINTR) continue;
#endif
      free(buf);
      return -1;
    }
    off += (int32_t)w;
  }
  free(buf);
  return 0;
}

int32_t mana_stdout_write_all(int32_t data_h) {
  fflush(stdout);
  return mana_fd_write_all(1, data_h);
}

int32_t mana_stderr_write_all(int32_t data_h) {
  fflush(stderr);
  return mana_fd_write_all(2, data_h);
}

static int32_t sock_alloc(mana_sock_t fd) {
  for (int i = 0; i < MANA_MAX_SOCKS; i++) {
    if (!g_socks[i].used) {
      g_socks[i].used = 1;
      g_socks[i].fd = fd;
      return i + 1;
    }
  }
  return -1;
}

static mana_sock_t sock_get(int32_t h) {
  if (h <= 0 || h > MANA_MAX_SOCKS || !g_socks[h - 1].used) return MANA_INVALID_SOCK;
  return g_socks[h - 1].fd;
}

static int mana_set_nonblock(mana_sock_t fd, int nb) {
#if defined(_WIN32)
  u_long mode = nb ? 1UL : 0UL;
  return ioctlsocket(fd, FIONBIO, &mode) == 0 ? 0 : -1;
#else
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags < 0) return -1;
  if (nb) flags |= O_NONBLOCK;
  else flags &= ~O_NONBLOCK;
  return fcntl(fd, F_SETFL, flags) == 0 ? 0 : -1;
#endif
}

int32_t mana_http_listen(int32_t host_h, int32_t port) {
  mana_net_init();
  int32_t hlen = 0;
  char *host = mana_dup_cstr(host_h, &hlen);
  if (!host || port < 0 || port > 65535) {
    free(host);
    return -1;
  }
  char port_buf[16];
  snprintf(port_buf, sizeof(port_buf), "%d", (int)port);

  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_flags = AI_PASSIVE;

  struct addrinfo *res = NULL;
  const char *node = (hlen > 0) ? host : "127.0.0.1";
  if (getaddrinfo(node, port_buf, &hints, &res) != 0) {
    free(host);
    return -1;
  }
  free(host);

  mana_sock_t fd = MANA_INVALID_SOCK;
  for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
    fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (fd == MANA_INVALID_SOCK) continue;
    int yes = 1;
#if defined(_WIN32)
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, (const char *)&yes, (int)sizeof(yes));
#else
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
#endif
    if (bind(fd, ai->ai_addr, (socklen_t)ai->ai_addrlen) == 0 && listen(fd, 64) == 0) {
      break;
    }
    mana_close_sock(fd);
    fd = MANA_INVALID_SOCK;
  }
  freeaddrinfo(res);
  if (fd == MANA_INVALID_SOCK) return -1;

  int32_t sh = sock_alloc(fd);
  if (sh < 0) {
    mana_close_sock(fd);
    return -1;
  }
  return sh;
}

int32_t mana_http_local_port(int32_t srv_h) {
  mana_sock_t fd = sock_get(srv_h);
  if (fd == MANA_INVALID_SOCK) return -1;
  struct sockaddr_storage ss;
  socklen_t slen = (socklen_t)sizeof(ss);
  if (getsockname(fd, (struct sockaddr *)&ss, &slen) != 0) return -1;
  if (ss.ss_family == AF_INET) {
    return (int32_t)ntohs(((struct sockaddr_in *)&ss)->sin_port);
  }
  if (ss.ss_family == AF_INET6) {
    return (int32_t)ntohs(((struct sockaddr_in6 *)&ss)->sin6_port);
  }
  return -1;
}

int32_t mana_http_accept(int32_t srv_h, int32_t timeout_ms) {
  mana_sock_t fd = sock_get(srv_h);
  if (fd == MANA_INVALID_SOCK) return -1;
  if (g_stop_flag) return 0;

  struct pollfd pfd;
  pfd.fd = fd;
  pfd.events = POLLIN;
  pfd.revents = 0;
  int pr = mana_poll(&pfd, 1, timeout_ms < 0 ? -1 : timeout_ms);
  if (pr == 0) return 0;
  if (pr < 0) {
#if !defined(_WIN32)
    if (errno == EINTR) return 0;
#endif
    return -1;
  }
  mana_sock_t cfd = accept(fd, NULL, NULL);
  if (cfd == MANA_INVALID_SOCK) {
#if !defined(_WIN32)
    if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) return 0;
#endif
    return -1;
  }
  int32_t ch = sock_alloc(cfd);
  if (ch < 0) {
    mana_close_sock(cfd);
    return -1;
  }
  return ch;
}

int32_t mana_tcp_connect(int32_t host_h, int32_t port, int32_t timeout_ms) {
  mana_net_init();
  int32_t hlen = 0;
  char *host = mana_dup_cstr(host_h, &hlen);
  if (!host || hlen == 0 || port <= 0 || port > 65535) {
    free(host);
    return -1;
  }
  char port_buf[16];
  snprintf(port_buf, sizeof(port_buf), "%d", (int)port);

  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;

  struct addrinfo *res = NULL;
  if (getaddrinfo(host, port_buf, &hints, &res) != 0) {
    free(host);
    return -1;
  }
  free(host);

  mana_sock_t fd = MANA_INVALID_SOCK;
  for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
    fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (fd == MANA_INVALID_SOCK) continue;
    mana_set_nonblock(fd, 1);
    int rc = connect(fd, ai->ai_addr, (socklen_t)ai->ai_addrlen);
    if (rc == 0) {
      mana_set_nonblock(fd, 0);
      break;
    }
#if defined(_WIN32)
    int err = WSAGetLastError();
    int inprog = (err == WSAEWOULDBLOCK || err == WSAEINPROGRESS);
#else
    int inprog = (errno == EINPROGRESS);
#endif
    if (inprog) {
      struct pollfd pfd;
      pfd.fd = fd;
      pfd.events = POLLOUT;
      pfd.revents = 0;
      int pr = mana_poll(&pfd, 1, timeout_ms <= 0 ? 5000 : timeout_ms);
      if (pr > 0) {
        int so_err = 0;
        socklen_t elen = (socklen_t)sizeof(so_err);
#if defined(_WIN32)
        getsockopt(fd, SOL_SOCKET, SO_ERROR, (char *)&so_err, &elen);
#else
        getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &elen);
#endif
        if (so_err == 0) {
          mana_set_nonblock(fd, 0);
          break;
        }
      }
    }
    mana_close_sock(fd);
    fd = MANA_INVALID_SOCK;
  }
  freeaddrinfo(res);
  if (fd == MANA_INVALID_SOCK) return -1;

  int32_t sh = sock_alloc(fd);
  if (sh < 0) {
    mana_close_sock(fd);
    return -1;
  }
  return sh;
}

int32_t mana_http_send_all(int32_t sock_h, int32_t data_h) {
  mana_sock_t fd = sock_get(sock_h);
  if (fd == MANA_INVALID_SOCK) return -1;
  int32_t n = 0;
  char *buf = mana_dup_cstr(data_h, &n);
  if (!buf) return -1;
  int32_t off = 0;
  while (off < n) {
#if defined(_WIN32)
    int s = send(fd, buf + off, (int)(n - off), 0);
#else
    ssize_t s = send(fd, buf + off, (size_t)(n - off), MSG_NOSIGNAL);
#endif
    if (s <= 0) {
#if !defined(_WIN32)
      if (s < 0 && errno == EINTR) continue;
#endif
      free(buf);
      return -1;
    }
    off += (int32_t)s;
  }
  free(buf);
  return 0;
}

int32_t mana_tcp_recv_some(int32_t sock_h, int32_t max_bytes, int32_t timeout_ms) {
  mana_sock_t fd = sock_get(sock_h);
  if (fd == MANA_INVALID_SOCK) return -1;
  if (max_bytes <= 0) max_bytes = 65536;
  if (max_bytes > 4 * 1024 * 1024) max_bytes = 4 * 1024 * 1024;

  struct pollfd pfd;
  pfd.fd = fd;
  pfd.events = POLLIN;
  pfd.revents = 0;
  int pr = mana_poll(&pfd, 1, timeout_ms < 0 ? 5000 : timeout_ms);
  if (pr == 0) {
    return r4_alloc(0);
  }
  if (pr < 0) {
#if !defined(_WIN32)
    if (errno == EINTR) return r4_alloc(0);
#endif
    return -1;
  }
  unsigned char *buf = (unsigned char *)malloc((size_t)max_bytes);
  if (!buf) return -1;
#if defined(_WIN32)
  int r = recv(fd, (char *)buf, (int)max_bytes, 0);
#else
  ssize_t r = recv(fd, buf, (size_t)max_bytes, 0);
#endif
  if (r <= 0) {
    free(buf);
#if !defined(_WIN32)
    if (r < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) return r4_alloc(0);
#endif
    return -1;
  }
  int32_t out = mana_new_bytes(buf, (int32_t)r);
  free(buf);
  return out;
}

static int mana_ascii_tolower(int c) {
  return (c >= 'A' && c <= 'Z') ? (c + 32) : c;
}

static int mana_hdr_eq_ci(const char *s, size_t len, const char *lit) {
  size_t ll = strlen(lit);
  if (len != ll) return 0;
  for (size_t i = 0; i < len; i++) {
    if (mana_ascii_tolower((unsigned char)s[i]) != mana_ascii_tolower((unsigned char)lit[i])) return 0;
  }
  return 1;
}

static size_t mana_find_hdr_end(const unsigned char *buf, size_t len) {
  if (len < 4u) return 0u;
  for (size_t i = 0u; i + 3u < len; i++) {
    if (buf[i] == '\r' && buf[i + 1u] == '\n' && buf[i + 2u] == '\r' && buf[i + 3u] == '\n') {
      return i + 4u;
    }
  }
  return 0u;
}

static void mana_parse_req_framing(const unsigned char *buf, size_t hdr_end, int32_t *out_clen, int *out_chunked) {
  *out_clen = 0;
  *out_chunked = 0;
  size_t pos = 0u;
  while (pos < hdr_end) {
    size_t eol = pos;
    while (eol < hdr_end && buf[eol] != '\r' && buf[eol] != '\n') eol++;
    const char *line = (const char *)(buf + pos);
    size_t llen = eol - pos;
    const char *colon = NULL;
    for (size_t i = 0; i < llen; i++) {
      if (line[i] == ':') { colon = line + i; break; }
    }
    if (colon) {
      size_t klen = (size_t)(colon - line);
      const char *val = colon + 1;
      size_t vlen = llen - klen - 1u;
      while (vlen > 0u && (*val == ' ' || *val == '\t')) { val++; vlen--; }
      while (vlen > 0u && (val[vlen - 1u] == ' ' || val[vlen - 1u] == '\t')) vlen--;
      if (mana_hdr_eq_ci(line, klen, "content-length")) {
        int32_t n = 0;
        for (size_t i = 0; i < vlen; i++) {
          if (val[i] >= '0' && val[i] <= '9') {
            if (n > 200000000) { n = -1; break; }
            n = n * 10 + (val[i] - '0');
          } else {
            n = -1;
            break;
          }
        }
        *out_clen = n;
      } else if (mana_hdr_eq_ci(line, klen, "transfer-encoding")) {
        if (mana_hdr_eq_ci(val, vlen, "chunked")) *out_chunked = 1;
      }
    }
    pos = eol;
    if (pos < hdr_end && buf[pos] == '\r') pos++;
    if (pos < hdr_end && buf[pos] == '\n') pos++;
  }
}

static int mana_decode_chunked(const unsigned char *in, size_t in_len, unsigned char **out_buf, size_t *out_len) {
  unsigned char *res = (unsigned char *)malloc(in_len + 1u);
  if (!res) return -1;
  size_t rpos = 0u, wpos = 0u;
  for (;;) {
    size_t eol = rpos;
    while (eol + 1u < in_len && !(in[eol] == '\r' && in[eol + 1u] == '\n')) eol++;
    if (eol + 1u >= in_len) { free(res); return 0; } /* need more bytes */
    size_t chunk_sz = 0u;
    size_t i = rpos;
    while (i < eol && in[i] != ';') {
      unsigned char c = in[i];
      if (c >= '0' && c <= '9') chunk_sz = (chunk_sz << 4) | (size_t)(c - '0');
      else if (c >= 'a' && c <= 'f') chunk_sz = (chunk_sz << 4) | (size_t)(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') chunk_sz = (chunk_sz << 4) | (size_t)(c - 'A' + 10);
      else if (c == ' ' || c == '\t') { /* skip */ }
      else { free(res); return -1; }
      i++;
    }
    rpos = eol + 2u;
    if (chunk_sz == 0u) {
      if (rpos + 2u <= in_len && in[rpos] == '\r' && in[rpos + 1u] == '\n') {
        *out_buf = res;
        *out_len = wpos;
        return 1;
      }
      free(res);
      return 0;
    }
    if (rpos + chunk_sz + 2u > in_len) {
      free(res);
      return 0;
    }
    memcpy(res + wpos, in + rpos, chunk_sz);
    wpos += chunk_sz;
    rpos += chunk_sz + 2u;
  }
}

int32_t mana_http_read_req(int32_t cli_h, int32_t max_bytes, int32_t timeout_ms) {
  mana_sock_t fd = sock_get(cli_h);
  if (fd == MANA_INVALID_SOCK) return -1;
  if (max_bytes <= 0) max_bytes = 2 * 1024 * 1024;
  if (max_bytes > 8 * 1024 * 1024) max_bytes = 8 * 1024 * 1024;

  size_t cap = 4096u;
  size_t len = 0u;
  unsigned char *buf = (unsigned char *)malloc(cap);
  if (!buf) return -1;

  size_t hdr_end = 0u;
  int32_t clen = 0;
  int is_chunked = 0;

  for (;;) {
    if (hdr_end == 0u) {
      hdr_end = mana_find_hdr_end(buf, len);
      if (hdr_end > 0u) {
        mana_parse_req_framing(buf, hdr_end, &clen, &is_chunked);
        if (clen < 0 || (size_t)clen > (size_t)max_bytes) {
          free(buf);
          return -1;
        }
      }
    }
    if (hdr_end > 0u && !is_chunked && len >= hdr_end + (size_t)clen) {
      int32_t out = mana_new_bytes(buf, (int32_t)(hdr_end + (size_t)clen));
      free(buf);
      return out;
    }
    if (hdr_end > 0u && is_chunked) {
      unsigned char *decoded = NULL;
      size_t dlen = 0u;
      int cr = mana_decode_chunked(buf + hdr_end, len - hdr_end, &decoded, &dlen);
      if (cr < 0) { free(buf); return -1; }
      if (cr == 1) {
        size_t total = hdr_end + dlen;
        unsigned char *comb = (unsigned char *)malloc(total);
        if (!comb) { free(decoded); free(buf); return -1; }
        memcpy(comb, buf, hdr_end);
        if (dlen > 0u) memcpy(comb + hdr_end, decoded, dlen);
        free(decoded);
        free(buf);
        int32_t out = mana_new_bytes(comb, (int32_t)total);
        free(comb);
        return out;
      }
    }
    if (len >= (size_t)max_bytes + 65536u) {
      free(buf);
      return -1;
    }
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int pr = mana_poll(&pfd, 1, timeout_ms <= 0 ? 5000 : timeout_ms);
    if (pr <= 0) {
      free(buf);
      return (len == 0u) ? r4_alloc(0) : -1;
    }
    if (len + 4096u > cap) {
      cap *= 2u;
      if (cap > (size_t)max_bytes + 65536u) cap = (size_t)max_bytes + 65536u;
      unsigned char *nb = (unsigned char *)realloc(buf, cap);
      if (!nb) { free(buf); return -1; }
      buf = nb;
    }
#if defined(_WIN32)
    int r = recv(fd, (char *)(buf + len), (int)(cap - len), 0);
#else
    ssize_t r = recv(fd, buf + len, cap - len, 0);
#endif
    if (r <= 0) {
      free(buf);
      return (len == 0u) ? r4_alloc(0) : -1;
    }
    len += (size_t)r;
  }
}

int32_t mana_http_close(int32_t sock_h) {
  if (sock_h <= 0 || sock_h > MANA_MAX_SOCKS) return -1;
  if (!g_socks[sock_h - 1].used) return 0;
  mana_close_sock(g_socks[sock_h - 1].fd);
  g_socks[sock_h - 1].used = 0;
  g_socks[sock_h - 1].fd = MANA_INVALID_SOCK;
  return 0;
}

int32_t mana_remove_file(int32_t path_h) {
  int32_t n = 0;
  char *p = mana_dup_cstr(path_h, &n);
  if (!p || n == 0) {
    free(p);
    return -1;
  }
#if defined(_WIN32)
  int rc = _unlink(p);
#else
  int rc = unlink(p);
#endif
  free(p);
  return rc == 0 ? 0 : -1;
}

int32_t mana_file_size(int32_t path_h) {
  int32_t n = 0;
  char *p = mana_dup_cstr(path_h, &n);
  if (!p || n == 0) {
    free(p);
    return -1;
  }
  struct stat st;
  if (stat(p, &st) != 0 || ((st.st_mode & S_IFMT) != S_IFREG)) {
    free(p);
    return -1;
  }
  free(p);
  if (st.st_size < 0) return -1;
  if (st.st_size > 2147483647LL) return 2147483647;
  return (int32_t)st.st_size;
}

int32_t mana_realpath(int32_t path_h) {
  int32_t n = 0;
  char *p = mana_dup_cstr(path_h, &n);
  if (!p || n == 0) {
    free(p);
    return r4_alloc(0);
  }
#if defined(_WIN32)
  char *resolved = _fullpath(NULL, p, 0);
#else
  char *resolved = realpath(p, NULL);
#endif
  free(p);
  if (!resolved) return r4_alloc(0);
  size_t rlen = strlen(resolved);
  if (rlen > 65536u) {
    free(resolved);
    return r4_alloc(0);
  }
  int32_t out = mana_new_bytes((const unsigned char *)resolved, (int32_t)rlen);
  free(resolved);
  return out;
}

static int mana_buf_append_line(unsigned char **buf, size_t *len, size_t *cap, const char *name) {
  size_t nlen = strlen(name);
  if (nlen == 0u) return 0;
  size_t need = *len + nlen + 1u;
  if (need > 1048576u) return -1;
  if (need > *cap) {
    size_t ncap = (*cap == 0u) ? 512u : (*cap * 2u);
    while (ncap < need) ncap *= 2u;
    if (ncap > 1048576u) ncap = 1048576u;
    unsigned char *nb = (unsigned char *)realloc(*buf, ncap);
    if (!nb) return -1;
    *buf = nb;
    *cap = ncap;
  }
  memcpy(*buf + *len, name, nlen);
  (*buf)[*len + nlen] = '\n';
  *len = need;
  return 0;
}

int32_t mana_list_dir(int32_t path_h) {
  int32_t n = 0;
  char *p = mana_dup_cstr(path_h, &n);
  if (!p || n == 0) {
    free(p);
    return r4_alloc(0);
  }
  unsigned char *acc = NULL;
  size_t len = 0u, cap = 0u;
#if defined(_WIN32)
  size_t plen = strlen(p);
  char *pat = (char *)malloc(plen + 3u);
  if (!pat) { free(p); return r4_alloc(0); }
  memcpy(pat, p, plen);
  if (plen > 0u && p[plen - 1u] != '\\' && p[plen - 1u] != '/') {
    pat[plen++] = '\\';
  }
  pat[plen++] = '*';
  pat[plen] = '\0';
  WIN32_FIND_DATAA fd;
  HANDLE h = FindFirstFileA(pat, &fd);
  free(pat);
  free(p);
  if (h != INVALID_HANDLE_VALUE) {
    do {
      const char *nm = fd.cFileName;
      if (strcmp(nm, ".") == 0 || strcmp(nm, "..") == 0) continue;
      if (mana_buf_append_line(&acc, &len, &cap, nm) != 0) break;
    } while (FindNextFileA(h, &fd));
    FindClose(h);
  }
#else
  DIR *d = opendir(p);
  free(p);
  if (d) {
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
      const char *nm = ent->d_name;
      if (strcmp(nm, ".") == 0 || strcmp(nm, "..") == 0) continue;
      if (mana_buf_append_line(&acc, &len, &cap, nm) != 0) break;
    }
    closedir(d);
  }
#endif
  int32_t out = (acc && len > 0u) ? mana_new_bytes(acc, (int32_t)len) : r4_alloc(0);
  free(acc);
  return out;
}

int32_t mana_platform_name(void) {
#if defined(_WIN32)
  const char *name = "windows";
#elif defined(__APPLE__)
  const char *name = "darwin";
#else
  const char *name = "linux";
#endif
  return mana_new_bytes((const unsigned char *)name, (int32_t)strlen(name));
}

int32_t mana_desktop_ui_action(int32_t action_h, int32_t app_h, int32_t target_h) {
  int32_t al = 0, apl = 0, tl = 0;
  char *action = mana_dup_cstr(action_h, &al);
  char *app = mana_dup_cstr(app_h, &apl);
  char *target = mana_dup_cstr(target_h, &tl);
  (void)target;
#if defined(_WIN32)
  /* Native Win32 UI Automation stub: validates window presence safely without blind input injection. */
  HWND hwnd = (app && apl > 0) ? FindWindowA(NULL, app) : NULL;
  char out_buf[256];
  int wrote = snprintf(out_buf, sizeof(out_buf),
                       "{\"ok\":%s,\"platform\":\"windows\",\"backend\":\"win32-uia-stub\",\"windowFound\":%s,\"action\":\"%s\"}",
                       hwnd ? "true" : "false",
                       hwnd ? "true" : "false",
                       (action && al > 0 && al < 32) ? action : "inspect");
#else
  /* Fail-closed policy on non-Windows targets (no unguarded X11/Wayland input injection). */
  (void)action;
  (void)app;
  (void)al;
  (void)apl;
  (void)tl;
  const char *msg = "{\"ok\":false,\"platform\":\"linux\",\"backend\":\"fail-closed\",\"supported\":false,\"error\":\"Desktop UI automation is fail-closed on Linux; native Win32 UIA stub is compiled for Windows targets\"}";
  int wrote = (int)strlen(msg);
  char out_buf[256];
  memcpy(out_buf, msg, (size_t)wrote + 1u);
#endif
  free(action);
  free(app);
  free(target);
  if (wrote < 0) return r4_alloc(0);
  if (wrote > 255) wrote = 255;
  return mana_new_bytes((const unsigned char *)out_buf, (int32_t)wrote);
}

