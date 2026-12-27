"""Trusted Linux launcher. Read one request on stdin, never import the supplied script."""
import ctypes as ct
import errno
import json
import os
import subprocess
import sys
import tempfile


# Default deny, including sockets, process creation, namespace changes and IPC.
# execve is needed for bwrap's initial exec and cannot remove the filter.
ALLOWED = '''
execve read write readv writev pread64 close close_range lseek fstat newfstatat statx
openat access faccessat readlink readlinkat getdents64 getcwd chdir fcntl ioctl dup dup2 dup3
mmap mprotect munmap mremap madvise brk arch_prctl set_tid_address set_robust_list rseq
rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack futex getrandom getpid gettid getppid
getuid geteuid getgid getegid getgroups uname sysinfo sched_getaffinity sched_yield
clock_gettime clock_getres clock_nanosleep nanosleep gettimeofday times getrusage prlimit64
poll ppoll select pselect6 wait4 exit exit_group
'''.split()


def write_filter(fd):
    lib = ct.CDLL('libseccomp.so.2')
    lib.seccomp_init.restype = ct.c_void_p
    context = ct.c_void_p(lib.seccomp_init(0x00050000 | errno.EPERM))
    if not context:
        raise RuntimeError('seccomp_init')
    try:
        for name in ALLOWED:
            number = lib.seccomp_syscall_resolve_name(name.encode())
            if number < 0 or lib.seccomp_rule_add(context, 0x7fff0000, number, 0):
                raise RuntimeError(name)
        if lib.seccomp_export_bpf(context, fd):
            raise RuntimeError('seccomp_export_bpf')
        os.lseek(fd, 0, os.SEEK_SET)
    finally:
        lib.seccomp_release(context)


def run_script(request):
    with tempfile.TemporaryFile() as script, tempfile.TemporaryFile() as rules, tempfile.TemporaryFile() as output:
        script.write(request['script'].encode())
        script.seek(0)
        write_filter(rules.fileno())
        command = [
            '/usr/bin/prlimit', '--as=536870912', '--fsize=1048576', '--core=0', '--nofile=64', '--',
            '/usr/bin/bwrap', '--unshare-user', '--unshare-all', '--disable-userns', '--cap-drop', 'ALL',
            '--die-with-parent', '--new-session', '--clearenv',
            '--ro-bind', '/usr/bin/python3', '/usr/bin/python3', '--ro-bind', '/usr/lib', '/usr/lib',
            '--symlink', 'usr/lib', '/lib64', '--symlink', 'usr/lib', '/lib',
            '--ro-bind-data', str(script.fileno()), '/analysis.py', '--remount-ro', '/',
            '--seccomp', str(rules.fileno()), '/usr/bin/python3', '-ISB', '/analysis.py',
        ]
        try:
            child = subprocess.run(command, input=request['input'].encode(), stdout=output,
                                   stderr=subprocess.DEVNULL, timeout=request['timeout'],
                                   pass_fds=(script.fileno(), rules.fileno()), env={})
        except subprocess.TimeoutExpired:
            return dict(error='sandbox timeout')
        if child.returncode:
            return dict(error=f'sandbox or script failed ({child.returncode})')
        output.seek(0)
        return dict(python=sys.version.split()[0], stdout=output.read().decode())


if __name__ == '__main__':
    print(json.dumps(run_script(json.load(sys.stdin))))
