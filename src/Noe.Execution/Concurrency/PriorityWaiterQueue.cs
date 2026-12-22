namespace Noe.Execution.Concurrency;

internal interface IIntrusiveWaiterNode<TSelf>
    where TSelf : class, IIntrusiveWaiterNode<TSelf>
{
    TSelf? Prev { get; set; }
    TSelf? Next { get; set; }
    bool InQueue { get; set; }
}

/// <summary>
/// Allocation-free intrusive FIFO doubly-linked queue for async waiter nodes.
/// </summary>
internal struct IntrusiveWaiterQueue<TNode>
    where TNode : class, IIntrusiveWaiterNode<TNode>
{
    public TNode? Head;
    public TNode? Tail;
    public int Count;

    public void Enqueue(TNode node)
    {
        node.Prev = Tail;
        node.Next = null;
        node.InQueue = true;
        if (Tail is not null)
        {
            Tail.Next = node;
        }
        else
        {
            Head = node;
        }

        Tail = node;
        Count++;
    }

    public readonly TNode? Peek() => Head;

    public TNode Dequeue()
    {
        var node = Head!;
        Remove(node);
        return node;
    }

    public void Remove(TNode node)
    {
        if (!node.InQueue)
        {
            return;
        }

        if (node.Prev is not null)
        {
            node.Prev.Next = node.Next;
        }
        else
        {
            Head = node.Next;
        }

        if (node.Next is not null)
        {
            node.Next.Prev = node.Prev;
        }
        else
        {
            Tail = node.Prev;
        }

        node.Prev = null;
        node.Next = null;
        node.InQueue = false;
        Count--;
    }
}

/// <summary>
/// Two-priority intrusive FIFO waiter queue where <see cref="TurnPriority.Foreground"/> waiters
/// always wake ahead of <see cref="TurnPriority.Background"/> waiters.
/// </summary>
internal struct PriorityWaiterQueue<TNode>
    where TNode : class, IIntrusiveWaiterNode<TNode>
{
    public IntrusiveWaiterQueue<TNode> Foreground;
    public IntrusiveWaiterQueue<TNode> Background;

    public readonly int ForegroundCount => Foreground.Count;
    public readonly int BackgroundCount => Background.Count;
    public readonly int TotalCount => Foreground.Count + Background.Count;
    public readonly bool HasWaiters => Foreground.Count > 0 || Background.Count > 0;

    public readonly bool CanBypass(TurnPriority priority) =>
        priority == TurnPriority.Foreground
            ? Foreground.Count == 0
            : Foreground.Count == 0 && Background.Count == 0;

    public void Enqueue(TNode node, TurnPriority priority)
    {
        if (priority == TurnPriority.Foreground)
        {
            Foreground.Enqueue(node);
        }
        else
        {
            Background.Enqueue(node);
        }
    }

    public void Remove(TNode node, TurnPriority priority)
    {
        if (priority == TurnPriority.Foreground)
        {
            Foreground.Remove(node);
        }
        else
        {
            Background.Remove(node);
        }
    }

    public readonly TNode? PeekNext() =>
        Foreground.Count > 0 ? Foreground.Peek() : Background.Peek();

    public TNode DequeueNext() =>
        Foreground.Count > 0 ? Foreground.Dequeue() : Background.Dequeue();
}
