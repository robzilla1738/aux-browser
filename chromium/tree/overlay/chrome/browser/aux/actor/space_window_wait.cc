// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/space_window_wait.h"

#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/task/sequenced_task_runner.h"

namespace aux::actor {
namespace {

struct Wait {
  base::RepeatingCallback<std::optional<SpaceWindow>()> find;
  base::TimeDelta poll;
  base::TimeTicks deadline;
  base::OnceCallback<void(std::optional<SpaceWindow>)> done;
};

void Step(std::unique_ptr<Wait> wait) {
  std::optional<SpaceWindow> found = wait->find.Run();
  if (!found || found->window || !found->catching_up ||
      base::TimeTicks::Now() >= wait->deadline) {
    std::move(wait->done).Run(std::move(found));
    return;
  }
  const base::TimeDelta poll = wait->poll;
  base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE, base::BindOnce(&Step, std::move(wait)), poll);
}

}  // namespace

void WaitForSpaceWindow(
    base::RepeatingCallback<std::optional<SpaceWindow>()> find,
    base::TimeDelta poll,
    base::TimeDelta timeout,
    base::OnceCallback<void(std::optional<SpaceWindow>)> done) {
  Step(std::make_unique<Wait>(Wait{std::move(find), poll,
                                   base::TimeTicks::Now() + timeout,
                                   std::move(done)}));
}

}  // namespace aux::actor
